"""
Metric Source Audit
===================

Each dashboard metric must trace to one of: PPO agent output, Gymnasium env step,
XGBoost dynamics model, dataset CSV statistics, or derived from logged step history.

| Metric Name              | Formula                                              | Data Source                         | Units        | Update Frequency |
|--------------------------|------------------------------------------------------|-------------------------------------|--------------|------------------|
| T_current                | obs[T_MEAS-0]                                        | Environment observation             | std temp     | per step         |
| T_celsius                | DISPLAY_TARGET_C + T_current * DISPLAY_TEMP_SCALE    | config display mapping + obs        | °C           | per step         |
| P_ac                     | info["P_ac_new"] from env.step                       | Environment after action            | std power    | per step         |
| reward                   | env reward (-α·err² - β·|P_ac| + penalties/bonus)   | Gymnasium env step                  | scalar       | per step         |
| cumulative_reward        | Σ reward                                             | Episode reward log                  | scalar       | per step         |
| action                   | PPO.predict(obs) or safe-mode rule                   | PPO / safe-mode controller          | [-1, 1]      | per step         |
| energy_rl                | abs(P_ac) * ENERGY_SCALE                             | P_ac from env                       | kWh/step     | per step         |
| energy_baseline_step     | abs(baseline_P_ac) * ENERGY_SCALE                    | Rule-based baseline controller      | kWh/step     | per step         |
| cumulative_energy        | Σ energy_rl                                          | Episode energy log                  | kWh          | per step         |
| cumulative_baseline      | Σ energy_baseline_step                               | Baseline energy log                 | kWh          | per step         |
| energy_saved             | max(0, cumulative_baseline - cumulative_energy)      | Derived from logs                   | kWh          | per step         |
| savings_percent          | 100 * energy_saved / cumulative_baseline           | Derived (0 if baseline=0)           | %            | per step         |
| co2_saved                | energy_saved * CO2_KG_PER_KWH                      | Derived + config factor             | kg CO₂       | per step         |
| cooling_efficiency       | 100 * comfort_fraction / max(power_fraction, ε)    | T, target, COMFORT_BAND, P_ac, MAX  | %            | per step         |
| comfort_fraction         | max(0, 1 - max(0,|err|-band)/(t_max-target))         | Obs + env thresholds                | 0–1          | per step         |
| zone_cooling_pct         | (P_ac_zone - P_AC_MIN)/(P_AC_MAX-P_AC_MIN)*100       | Zone P_ac obs                       | %            | per step         |
| model_mae                | mean(|T_current - T_next_predicted|)                | Step history vs XGBoost one-step    | std temp     | per API call     |
| model_rmse               | sqrt(mean(err²))                                     | Step history                        | std temp     | per API call     |
| model_r2                 | r2_score(y_true, y_pred) on dataset holdout          | XGBoost + CSV                       | 0–1          | per API call     |
| action_entropy           | -Σ p_i log2(p_i) over {reduce,hold,increase} bins   | Episode action history              | bits         | per step         |
| reward_variance          | var(rewards last N steps)                            | Episode reward history              | scalar²      | per step         |
| exploration_rate         | action_entropy / log2(3)                           | Derived from action_entropy         | 0–1          | per step         |
| T_next_predicted         | dynamics_model.predict(obs)                          | XGBoost temp_model.pkl              | std temp     | per step         |
| baseline_P_ac            | rule_based_baseline(T, target)                       | Rule controller (see below)         | std power    | per step         |

Baseline controller (rule-based, documented):
  - If T > target + COMFORT_BAND → P_ac = MAX_COOLING (full cooling when overheating)
  - If T < target - COMFORT_BAND → P_ac = P_AC_MIN (minimum cooling when overcooled)
  - Else → P_ac = SAFE_COOLING (fixed moderate cooling in comfort band)

CO2 conversion: CO2_KG_PER_KWH from config (default 0.233 kg/kWh, UK grid average — configurable).
"""

from __future__ import annotations

import math
from typing import Iterable, Sequence

import numpy as np

from config import (
    COMFORT_BAND,
    CO2_KG_PER_KWH,
    DISPLAY_TARGET_C,
    DISPLAY_TEMP_SCALE,
    ENERGY_SCALE,
    MAX_COOLING,
    P_AC_MAX,
    P_AC_MIN,
    SAFE_COOLING,
)


def to_celsius(t_std: float) -> float:
    return DISPLAY_TARGET_C + float(t_std) * DISPLAY_TEMP_SCALE


def cooling_pct(p_ac: float) -> float:
    return float(np.clip((p_ac - P_AC_MIN) / (P_AC_MAX - P_AC_MIN) * 100.0, 0.0, 100.0))


def baseline_p_ac(t_current: float, target: float) -> float:
    """Rule-based baseline: fixed aggressive cooling when hot, min when cold, else SAFE_COOLING."""
    err = t_current - target
    if err > COMFORT_BAND:
        return MAX_COOLING
    if err < -COMFORT_BAND:
        return P_AC_MIN
    return SAFE_COOLING


def step_energy(p_ac: float) -> float:
    return abs(float(p_ac)) * ENERGY_SCALE


def comfort_fraction(t_current: float, target: float, t_max: float) -> float:
    err = abs(t_current - target)
    if err <= COMFORT_BAND:
        return 1.0
    span = max(t_max - target, 1e-6)
    return max(0.0, 1.0 - (err - COMFORT_BAND) / span)


def cooling_efficiency(t_current: float, target: float, t_max: float, p_ac: float) -> float:
    """
    Comfort achieved per unit normalized cooling power.
    High score = maintaining target with minimal |P_ac|.
    """
    cf = comfort_fraction(t_current, target, t_max)
    power_frac = abs(p_ac) / max(MAX_COOLING, 1e-6)
    if power_frac < 1e-9:
        return 100.0 if cf >= 1.0 else 0.0
    return float(min(100.0, 100.0 * cf / power_frac))


def co2_from_energy_saved(energy_saved_kwh: float) -> float:
    return max(0.0, float(energy_saved_kwh)) * CO2_KG_PER_KWH


def savings_percent(energy_saved: float, cumulative_baseline: float) -> float:
    if cumulative_baseline <= 0:
        return 0.0
    return 100.0 * max(0.0, energy_saved) / cumulative_baseline


def zone_comfort_score(zone_temp: float, target: float, t_max: float) -> float:
    """Per-zone comfort index 0–100 from standardized temperature."""
    return comfort_fraction(zone_temp, target, t_max) * 100.0


def action_bucket(action: float, threshold: float = 0.3) -> str:
    if action > threshold:
        return "increase"
    if action < -threshold:
        return "reduce"
    return "hold"


def action_entropy(actions: Sequence[float], threshold: float = 0.3) -> float:
    """Shannon entropy (bits) of action distribution over reduce/hold/increase bins."""
    if not actions:
        return 0.0
    counts = {"reduce": 0, "hold": 0, "increase": 0}
    for a in actions:
        counts[action_bucket(float(a), threshold)] += 1
    n = len(actions)
    entropy = 0.0
    for c in counts.values():
        if c > 0:
            p = c / n
            entropy -= p * math.log2(p)
    return entropy


def exploration_rate(actions: Sequence[float], threshold: float = 0.3) -> float:
    """Normalized entropy in [0, 1] for 3 action categories."""
    max_entropy = math.log2(3)
    if max_entropy <= 0:
        return 0.0
    return action_entropy(actions, threshold) / max_entropy


def reward_variance(rewards: Sequence[float]) -> float:
    if len(rewards) < 2:
        return 0.0
    return float(np.var(rewards))


def model_errors(history: Iterable[dict]) -> tuple[float | None, float | None]:
    errs = [
        abs(h["T_current"] - h["T_next_predicted"])
        for h in history
        if "T_current" in h and "T_next_predicted" in h
    ]
    if not errs:
        return None, None
    mae = float(np.mean(errs))
    rmse = float(np.sqrt(np.mean(np.square(errs))))
    return mae, rmse
