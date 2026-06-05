import json
import logging
import os
import threading
import time
import traceback
from datetime import datetime

import numpy as np
from stable_baselines3 import PPO
from stable_baselines3.common.vec_env import DummyVecEnv, VecNormalize

from alerts.alert_manager import AlertManager
from config import (
    DELTA_SCALE,
    DISPLAY_TARGET_C,
    DISPLAY_TEMP_SCALE,
    MAX_COOLING,
    MAX_STEPS,
    MODEL_DIR,
    PREDICTION_BAND_STD,
    SAFE_COOLING,
    SHUTDOWN_THRESHOLD,
    SIM_INTERVAL,
    TARGET_COL,
    TEMP_COL,
    CO2_KG_PER_KWH,
    ENERGY_SCALE,
)
from env.datacenter_env import DataCenterCoolingEnv
from simulation.metrics import (
    action_entropy,
    baseline_p_ac,
    co2_from_energy_saved,
    comfort_fraction,
    cooling_efficiency,
    cooling_pct,
    exploration_rate,
    model_errors,
    reward_variance,
    savings_percent,
    step_energy,
    to_celsius,
    zone_comfort_score,
)

logger = logging.getLogger(__name__)
SETTINGS_PATH = "settings.json"


class SimulationRunner:
    STOPPED = "STOPPED"
    RUNNING = "RUNNING"
    SAFE_MODE = "SAFE_MODE"
    EMERGENCY = "EMERGENCY"

    def __init__(self, socketio=None):
        self.socketio = socketio
        self.alert_manager = AlertManager(socketio)
        self.state = self.STOPPED
        self._thread = None
        self._loop_active = False
        self._stop_event = threading.Event()
        self._lock = threading.Lock()
        self._start_time = time.time()
        self.last_step_time = time.time()
        self.sim_interval = SIM_INTERVAL
        self._watchdog_stop = threading.Event()

        self.env = DataCenterCoolingEnv()
        self.feature_cols = self.env.feature_cols
        self._zone_temp_cols = [f"T_MEAS-{i}" for i in range(4)]
        self._zone_cool_cols = [f"P_ac-{i}" for i in range(4)]
        self._zone_temp_idx = [self.feature_cols.index(c) for c in self._zone_temp_cols]
        self._zone_cool_idx = [self.feature_cols.index(c) for c in self._zone_cool_cols]

        vec_env = DummyVecEnv([lambda: self.env])
        vec_path = os.path.join(MODEL_DIR, "vec_normalize.pkl")
        self.vec_env = VecNormalize.load(vec_path, vec_env)
        self.vec_env.training = False
        self.vec_env.norm_reward = False

        ppo_path = os.path.join(MODEL_DIR, "ppo_datacenter_cooling")
        self.agent = PPO.load(ppo_path, env=self.vec_env)

        self.target_temp = self.env.target_temp
        self.t_max = self.env.t_max
        self.history = []
        self.episode_history = []
        self.cumulative_reward = 0.0
        self.cumulative_energy = 0.0
        self.baseline_energy = 0.0
        self._last_payload = {}
        self._shutdown_info = None
        self._load_settings()
        self.env.reset()
        self._start_watchdog()

    def _load_settings(self):
        if not os.path.isfile(SETTINGS_PATH):
            return
        try:
            with open(SETTINGS_PATH, encoding="utf-8") as f:
                s = json.load(f)
            self.sim_interval = float(s.get("sim_interval", self.sim_interval))
            if "target_temp" in s:
                self.target_temp = float(s["target_temp"])
        except Exception as exc:
            logger.warning("Settings load failed: %s", exc)

    def apply_settings(self, data):
        self.sim_interval = float(data.get("sim_interval", self.sim_interval))
        if "target_temp" in data:
            self.target_temp = float(data["target_temp"])
        with open(SETTINGS_PATH, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
        return True

    def _start_watchdog(self):
        def watchdog():
            while not self._watchdog_stop.is_set():
                time.sleep(2.0)
                if self.state not in (self.RUNNING, self.SAFE_MODE):
                    continue
                stale = time.time() - self.last_step_time
                if stale > self.sim_interval * 3 and self._loop_active:
                    logger.warning("Watchdog: simulation stalled (%.1fs), restarting loop", stale)
                    self._loop_active = False
                    self._stop_event.set()
                    time.sleep(0.5)
                    self._stop_event.clear()
                    if self.state in (self.RUNNING, self.SAFE_MODE):
                        self._spawn_loop()

        threading.Thread(target=watchdog, daemon=True).start()

    def _emit(self, event, data):
        if self.socketio:
            self.socketio.emit(event, data)

    def _sleep(self, seconds):
        if self.socketio:
            self.socketio.sleep(seconds)
        else:
            time.sleep(seconds)

    def _spawn_loop(self):
        if self._loop_active:
            return
        self._loop_active = True
        if self.socketio:
            self.socketio.start_background_task(self._loop)
        else:
            self._thread = threading.Thread(target=self._loop, daemon=True)
            self._thread.start()

    def _to_celsius(self, t_std):
        return to_celsius(t_std)

    def _cooling_pct(self, p_ac):
        return cooling_pct(p_ac)

    def _recommended_action(self, t_pred):
        err = t_pred - self.target_temp
        if err > 0.5:
            return "boost"
        if err < -0.5:
            return "reduce"
        return "hold"

    def _agent_decision(self, action):
        a = float(action[0]) if hasattr(action, "__len__") else float(action)
        if a > 0.3:
            return "Increasing cooling power"
        if a < -0.3:
            return "Reducing cooling — energy save"
        return "Maintaining current setpoint"

    def _build_payload(self, step, obs, T_current, T_next, P_ac, action, reward, done, truncated):
        zone_temps = [float(obs[i]) for i in self._zone_temp_idx]
        zone_cooling = [self._cooling_pct(float(obs[i])) for i in self._zone_cool_idx]
        zone_comfort = [
            round(zone_comfort_score(t, self.target_temp, self.t_max), 2) for t in zone_temps
        ]

        action_val = float(action[0]) if hasattr(action, "__len__") else float(action)
        energy = step_energy(P_ac)
        baseline_ac = baseline_p_ac(T_current, self.target_temp)
        baseline_step = step_energy(baseline_ac)
        self.cumulative_energy += energy
        self.baseline_energy += baseline_step

        cf = comfort_fraction(T_current, self.target_temp, self.t_max)
        eff = cooling_efficiency(T_current, self.target_temp, self.t_max, P_ac)
        energy_saved = max(0.0, self.baseline_energy - self.cumulative_energy)
        co2_saved = co2_from_energy_saved(energy_saved)
        pct_saved = savings_percent(energy_saved, self.baseline_energy)

        episode_actions = [h["action"] for h in self.episode_history] + [action_val]
        episode_rewards = [h["reward"] for h in self.episode_history] + [float(reward)]
        act_entropy = action_entropy(episode_actions)
        explore = exploration_rate(episode_actions)
        rew_var = reward_variance(episode_rewards[-20:])

        return {
            "step": step,
            "T_current": T_current,
            "T_next_predicted": T_next,
            "T_target": self.target_temp,
            "T_target_celsius": round(self._to_celsius(self.target_temp), 2),
            "T_celsius": round(self._to_celsius(T_current), 2),
            "t_max": self.t_max,
            "P_ac": P_ac,
            "baseline_p_ac": round(baseline_ac, 4),
            "action": action_val,
            "reward": float(reward),
            "cumulative_reward": round(self.cumulative_reward, 4),
            "energy": round(energy, 6),
            "baseline_energy_step": round(baseline_step, 6),
            "cumulative_energy": round(self.cumulative_energy, 4),
            "comfort_fraction": round(cf, 4),
            "cooling_efficiency": round(eff, 2),
            "efficiency": round(eff, 2),
            "co2_saved": round(co2_saved, 4),
            "energy_saved": round(energy_saved, 4),
            "baseline_energy": round(self.baseline_energy, 4),
            "savings_percent": round(pct_saved, 2),
            "co2_kg_per_kwh": CO2_KG_PER_KWH,
            "energy_scale": ENERGY_SCALE,
            "action_entropy": round(act_entropy, 4),
            "exploration_rate": round(explore, 4),
            "reward_variance": round(rew_var, 6),
            "agent_decision": self._agent_decision(action),
            "system_state": self.state,
            "zone_temps": zone_temps,
            "zone_cooling": zone_cooling,
            "zone_comfort": zone_comfort,
            "done": bool(done),
            "truncated": bool(truncated),
        }

    def _resolve_obs(self, current_obs=None):
        if current_obs is not None:
            return np.asarray(current_obs, dtype=np.float32).copy()
        if self.env._current_obs is not None:
            return self.env._current_obs.copy()
        return None

    def predict_forward(self, steps=6, current_obs=None):
        obs = self._resolve_obs(current_obs)
        target = self.target_temp
        if obs is None:
            return {"predictions": [], "current_temp": 0.0, "target_temp": target}

        obs = obs.copy()
        idx_temp = self.env._idx_temp
        current_temp = float(obs[idx_temp])
        predictions = []
        for i in range(1, steps + 1):
            t_pred = float(self.env.dynamics_model.predict(obs.reshape(1, -1))[0])
            predictions.append({
                "step": i,
                "predicted_temp": round(t_pred, 4),
                "upper": round(t_pred + PREDICTION_BAND_STD, 4),
                "lower": round(t_pred - PREDICTION_BAND_STD, 4),
                "action": self._recommended_action(t_pred),
            })
            obs[idx_temp] = t_pred

        return {
            "predictions": predictions,
            "current_temp": round(current_temp, 4),
            "target_temp": target,
        }

    def predict_horizon(self, steps=6):
        result = self.predict_forward(steps)
        return result.get("predictions", []) if isinstance(result, dict) else result

    def _compute_dataset_r2(self):
        import pandas as pd
        from sklearn.metrics import r2_score
        from config import DATA_PATH

        df = pd.read_csv(DATA_PATH)
        sample_n = min(2000, len(df))
        sample = df.sample(sample_n, random_state=42)
        x = sample[self.feature_cols].values
        y_true = sample[TARGET_COL].values
        y_pred = self.env.dynamics_model.predict(x)
        return float(r2_score(y_true, y_pred))

    def get_model_stats(self):
        model = self.env.dynamics_model
        importances = []
        if hasattr(model, "feature_importances_"):
            pairs = sorted(
                zip(self.feature_cols, model.feature_importances_),
                key=lambda x: x[1],
                reverse=True,
            )[:10]
            importances = [{"feature": n, "importance": float(v)} for n, v in pairs]
        mae, rmse = model_errors(self.history)
        try:
            r2 = self._compute_dataset_r2()
        except Exception:
            r2 = None
        import pandas as pd
        from config import DATA_PATH, TEMP_COL
        df = pd.read_csv(DATA_PATH)
        return {
            "r2": round(r2, 4) if r2 is not None else None,
            "rmse": round(rmse, 4) if rmse is not None else None,
            "mae": round(mae, 4) if mae is not None else None,
            "features": len(self.feature_cols),
            "target_col": TARGET_COL,
            "temp_col": TEMP_COL,
            "temp_mean": float(df[TEMP_COL].mean()),
            "temp_std": float(df[TEMP_COL].std()),
            "temp_mean_c": round(to_celsius(float(df[TEMP_COL].mean())), 2),
            "temp_std_c": round(float(df[TEMP_COL].std()) * DISPLAY_TEMP_SCALE, 2),
            "display_target_c": DISPLAY_TARGET_C,
            "display_temp_scale": DISPLAY_TEMP_SCALE,
            "t_max": self.t_max,
            "target_temp": self.target_temp,
            "co2_kg_per_kwh": CO2_KG_PER_KWH,
            "energy_scale": ENERGY_SCALE,
            "prediction_band_std": PREDICTION_BAND_STD,
            "feature_importance": importances,
        }

    def get_health(self):
        return {
            "status": "ok",
            "last_step_time": self.last_step_time,
            "current_step": self._last_payload.get("step", 0),
            "system_state": self.state,
            "uptime": round(time.time() - self._start_time, 1),
            "loop_active": self._loop_active,
        }

    def _new_episode(self):
        self.env.reset()
        self.vec_env.reset()
        self.episode_history.clear()
        self.cumulative_reward = 0.0
        self.cumulative_energy = 0.0
        self.baseline_energy = 0.0

    def start(self):
        with self._lock:
            if self.state == self.EMERGENCY:
                return False
            self._stop_event.clear()
            self._new_episode()
            self.history.clear()
            self.state = self.RUNNING
            self._spawn_loop()
            return True

    def stop(self):
        with self._lock:
            self.state = self.STOPPED
            self._stop_event.set()
            self._loop_active = False

    def safe_mode(self):
        with self._lock:
            if self.state == self.EMERGENCY:
                return False
            self.state = self.SAFE_MODE
            self.alert_manager.notify_safe_mode()
            self._emit("safe_mode_activated", {"state": self.SAFE_MODE})
            return True

    def emergency_shutdown(self, reason="Manual emergency shutdown"):
        with self._lock:
            T_current = (
                float(self.env._current_obs[self.env._idx_temp])
                if self.env._current_obs is not None
                else 0.0
            )
            self.state = self.EMERGENCY
            self._stop_event.set()
            self._loop_active = False
            if self.env._current_obs is not None:
                self.env._current_obs[self.env._idx_cool] = MAX_COOLING

            self.alert_manager.add_alert(AlertManager.EMERGENCY, "Emergency shutdown", reason)

            ts = datetime.utcnow().isoformat() + "Z"
            self._shutdown_info = {
                "time": ts,
                "timestamp": ts,
                "temperature": T_current,
                "temperature_c": self._to_celsius(T_current),
                "reason": reason,
            }
            with open("shutdown_log.json", "w", encoding="utf-8") as f:
                json.dump(self._shutdown_info, f, indent=2)

            self._emit("shutdown_triggered", self._shutdown_info)
            return self._shutdown_info

    def resume(self):
        with self._lock:
            if self.state not in (self.EMERGENCY, self.STOPPED):
                return False
            self._stop_event.clear()
            self._loop_active = False
            self._shutdown_info = None
            self.state = self.RUNNING
            self.alert_manager.notify_resumed()
            self._emit("system_resumed", {"state": self.RUNNING})
        self._spawn_loop()
        return True

    def reset_simulation(self):
        with self._lock:
            self._stop_event.set()
            time.sleep(0.05)
            self._new_episode()
            self.history.clear()
            self.state = self.STOPPED
            self._stop_event.clear()
            return self.env._current_obs

    def get_status(self):
        return {
            "state": self.state,
            "cumulative_reward": self.cumulative_reward,
            "last": self._last_payload,
            "target_temp": self.target_temp,
            "t_max": self.t_max,
            "shutdown": self._shutdown_info,
        }

    def _loop(self):
        while not self._stop_event.is_set():
            try:
                trigger_shutdown = None
                episode_ended = False

                with self._lock:
                    if self.state not in (self.RUNNING, self.SAFE_MODE):
                        break

                    obs = self.env._current_obs
                    if obs is None:
                        self.env.reset()
                        self.vec_env.reset()
                        obs = self.env._current_obs

                    T_current = float(obs[self.env._idx_temp])

                    if self.state == self.SAFE_MODE:
                        P_ac_now = float(obs[self.env._idx_cool])
                        delta = (SAFE_COOLING - P_ac_now) / DELTA_SCALE
                        action = np.array([np.clip(delta, -1.0, 1.0)], dtype=np.float32)
                    elif self.state == self.EMERGENCY:
                        break
                    else:
                        obs_norm = self.vec_env.normalize_obs(obs.reshape(1, -1))
                        action, _ = self.agent.predict(obs_norm, deterministic=True)
                        action = np.asarray(action, dtype=np.float32).flatten()

                    action_step = np.asarray(action, dtype=np.float32).reshape(-1)
                    next_obs, reward, done, truncated, info = self.env.step(action_step)
                    self.cumulative_reward += float(reward)

                    T_next = float(info["T_next"])
                    P_ac = float(info["P_ac_new"])
                    step = int(info["step"])

                    payload = self._build_payload(
                        step, next_obs, T_current, T_next, P_ac, action, reward, done, truncated
                    )
                    self._last_payload = payload
                    self.last_step_time = time.time()
                    self.history.append(payload)
                    self.episode_history.append(payload)
                    if len(self.history) > 200:
                        self.history.pop(0)

                    self.alert_manager.check(T_current, self.target_temp, done=done)
                    self._emit("step_update", payload)

                    if self.state == self.RUNNING and (T_current - self.target_temp) > SHUTDOWN_THRESHOLD:
                        trigger_shutdown = "Auto-shutdown: temperature exceeded SHUTDOWN_THRESHOLD"
                    elif done or truncated:
                        episode_ended = True
                        self.alert_manager.notify_episode_complete()
                        self._emit("episode_end", {"step": step, "done": done, "truncated": truncated})

                if trigger_shutdown:
                    self.emergency_shutdown(reason=trigger_shutdown)
                    break

                if episode_ended and self.state in (self.RUNNING, self.SAFE_MODE):
                    with self._lock:
                        self._new_episode()

                self._sleep(self.sim_interval)

            except Exception as exc:
                logger.error("Simulation loop error: %s\n%s", exc, traceback.format_exc())
                self._loop_active = False
                self._sleep(2.0)
                if not self._stop_event.is_set() and self.state in (self.RUNNING, self.SAFE_MODE):
                    self._spawn_loop()
                break

        self._loop_active = False
        with self._lock:
            if self.state == self.RUNNING:
                self.state = self.STOPPED
