import numpy as np
import pandas as pd
import joblib
import gymnasium as gym
from gymnasium import spaces

from config import (
    MODEL_DIR,
    DATA_PATH,
    TARGET_COL,
    TEMP_COL,
    COOL_COL,
    DELTA_SCALE,
    P_AC_MIN,
    P_AC_MAX,
    MAX_STEPS,
    NOISE_STD,
    COMFORT_BAND,
    ALPHA,
    BETA,
    GAMMA,
    DELTA_R,
)


class DataCenterCoolingEnv(gym.Env):
    COL_TEMP = TEMP_COL
    COL_COOL = COOL_COL

    def __init__(self):
        super().__init__()
        df = pd.read_csv(DATA_PATH)
        self.feature_cols = [c for c in df.columns if c != TARGET_COL]
        self.n_features = len(self.feature_cols)
        self._idx_temp = self.feature_cols.index(self.COL_TEMP)
        self._idx_cool = self.feature_cols.index(self.COL_COOL)
        self.dataset = df[self.feature_cols].dropna().reset_index(drop=True)
        self.target_temp = float(df[TEMP_COL].mean())
        self.t_max = float(df[TEMP_COL].mean() + 2.5 * df[TEMP_COL].std())
        self.dynamics_model = joblib.load(f"{MODEL_DIR}/temp_model.pkl")
        self.observation_space = spaces.Box(
            -np.inf, np.inf, shape=(self.n_features,), dtype=np.float32
        )
        self.action_space = spaces.Box(-1.0, 1.0, shape=(1,), dtype=np.float32)
        self._step_count = 0
        self._current_obs = None

    def reset(self, seed=None, options=None):
        super().reset(seed=seed)
        row = self.dataset.sample(
            1, random_state=self.np_random.integers(0, 2**31)
        ).iloc[0]
        self._current_obs = row[self.feature_cols].values.astype(np.float32)
        self._step_count = 0
        return self._current_obs.copy(), {}

    def step(self, action):
        T_t = float(self._current_obs[self._idx_temp])
        P_ac = float(self._current_obs[self._idx_cool])
        delta = float(np.clip(action[0], -1.0, 1.0)) * DELTA_SCALE
        P_ac_new = float(np.clip(P_ac + delta, P_AC_MIN, P_AC_MAX))
        features = self._current_obs.copy()
        features[self._idx_cool] = P_ac_new
        T_next = float(self.dynamics_model.predict(features.reshape(1, -1))[0])
        if NOISE_STD > 0:
            T_next += self.np_random.normal(0.0, NOISE_STD)
        err = T_next - self.target_temp
        reward = (
            -ALPHA * err**2
            - BETA * abs(P_ac_new)
            + (-GAMMA if T_next > self.t_max else 0.0)
            + (DELTA_R if abs(err) < COMFORT_BAND else 0.0)
        )
        done = bool(T_next > self.t_max)
        self._step_count += 1
        truncated = self._step_count >= MAX_STEPS
        next_obs = features.copy()
        next_obs[self._idx_temp] = T_next
        self._current_obs = next_obs
        return (
            next_obs.copy(),
            reward,
            done,
            truncated,
            {
                "T_t": T_t,
                "T_next": T_next,
                "P_ac_new": P_ac_new,
                "step": self._step_count,
            },
        )
