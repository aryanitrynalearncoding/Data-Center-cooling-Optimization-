# Dashboard Metrics Audit Report

All metrics are computed in `simulation/metrics.py` and `simulation/runner.py`, then displayed by the frontend from Socket.IO `step_update` payloads. See the **Metric Source Audit** table in `simulation/metrics.py` for formulas and update frequency.

---

## Metrics That Were Fake (Corrected)

| Metric | Previous (Invalid) | Corrected Formula | Source |
|--------|-------------------|-------------------|--------|
| **Cooling Efficiency** | `100 - \|T-target\| × 20` (arbitrary) | `100 × comfort_fraction / (\|P_ac\|/MAX_COOLING)` | Env obs, P_ac, COMFORT_BAND, t_max |
| **Energy baseline** | Always `MAX_COOLING × 0.1` per step | Rule-based: MAX if hot, MIN if cold, else SAFE_COOLING | `baseline_p_ac(T, target)` |
| **CO₂ saved** | Hardcoded `× 0.233` in code only | `energy_saved × CO2_KG_PER_KWH` | `config.py` (configurable) |
| **R² score** | Hardcoded `0.995` | `sklearn.r2_score` on 2000-row dataset sample | XGBoost + CSV |
| **PPO Confidence** | "High/Low" from action variance threshold | **Removed** — replaced with **action entropy (bits)** | Episode action bins |
| **Exploration %** | `min(1, action_variance) × 100` (invalid) | `action_entropy / log2(3) × 100` | Shannon entropy of actions |
| **PPO Stability** | "Stable/Variable" from variance threshold | **Reward variance** over last 20 steps (numeric) | Episode reward log |
| **Analytics efficiency trend** | `(cooling%/power)×10` capped at 100 | Uses payload `cooling_efficiency` | Backend metrics |
| **Zone heatmap "efficiency"** | `100 - \|T-target\|×20` | `zone_comfort_score` per zone | comfort_fraction per zone |
| **Energy page baseline line** | Fixed `0.3 kWh/step` | `baseline_energy_step` from rule controller | Per-step payload |
| **Temp display mean/std** | Hardcoded 24°C / scale 5 | `display_target_c`, `display_temp_scale` from config; dataset stats in API | config + CSV |

---

## Metrics That Are Valid (Unchanged Source)

| Metric | Formula | Source |
|--------|---------|--------|
| **T_current / T_celsius** | obs + display mapping | Environment + config |
| **P_ac** | `info["P_ac_new"]` after env.step | Gymnasium env |
| **reward** | `-α·err² - β·\|P_ac\| + penalties/bonus` | Env reward function |
| **cumulative_reward** | Σ reward | Episode log |
| **action** | PPO.predict (deterministic) or safe-mode delta | PPO / safe controller |
| **T_next_predicted** | XGBoost one-step ahead | temp_model.pkl |
| **MAE / RMSE (live)** | Errors on `\|T_current - T_next_predicted\|` | Simulation history |
| **Feature importance** | XGBoost `feature_importances_` | Trained model |
| **Zone cooling %** | `(P_ac - MIN)/(MAX-MIN) × 100` | Zone P_ac observations |
| **Forecast steps** | Iterative XGBoost roll-forward | predict_forward |
| **Risk forecast counts** | Steps vs t_max and target−1.0 | Forecast + env thresholds |
| **Agent decision text** | Thresholds on action value | PPO action output |
| **System health** | Alert levels + temperature error | AlertManager + obs |

---

## Exact Formulas (Post-Correction)

### Cooling efficiency
```
comfort_fraction = 1                          if |T - target| ≤ COMFORT_BAND
                 = max(0, 1 - (|T-target|-band)/(t_max-target))  otherwise

power_fraction = |P_ac| / MAX_COOLING

cooling_efficiency = 100 × comfort_fraction / power_fraction   (cap 100%)
```

### Energy
```
energy_rl      = |P_ac| × ENERGY_SCALE
energy_baseline = |baseline_P_ac(T)| × ENERGY_SCALE

energy_saved   = max(0, Σ baseline - Σ rl)
savings_percent = 100 × energy_saved / Σ baseline
```

### Baseline controller (rule-based)
```
if T > target + COMFORT_BAND → P_ac = MAX_COOLING
if T < target - COMFORT_BAND → P_ac = P_AC_MIN
else                         → P_ac = SAFE_COOLING
```

### CO₂
```
co2_saved (kg) = energy_saved (kWh) × CO2_KG_PER_KWH
```
Default `CO2_KG_PER_KWH = 0.233` (UK grid average; change in `config.py`).

### PPO action entropy
```
Bucket actions: reduce (a<-0.3), hold (|a|≤0.3), increase (a>0.3)
H = -Σ p_i log2(p_i)   over episode actions
exploration_rate = H / log2(3)
```

### Reward stability
```
reward_variance = Var(rewards[-20:])   over current episode
```

### Model R²
```
R² = r2_score(y_true, y_pred) on random 2000-row sample from final_dataset_ready.csv
```

---

## Configuration (`config.py`)

| Constant | Default | Purpose |
|----------|---------|---------|
| `ENERGY_SCALE` | 0.1 | kWh per step per unit \|P_ac\| |
| `CO2_KG_PER_KWH` | 0.233 | kg CO₂ per kWh (documented, configurable) |
| `PREDICTION_BAND_STD` | 0.03 | Forecast upper/lower band (std temp units) |
| `DISPLAY_TARGET_C` | 24.0 | Celsius mapping intercept |
| `DISPLAY_TEMP_SCALE` | 5.0 | Celsius mapping slope |

---

## Faculty Review Talking Points

1. **Every KPI on the dashboard** originates from the live Gymnasium loop, PPO policy, or XGBoost model — not random or demo numbers.
2. **Energy savings** compare PPO against a documented **rule-based baseline**, not an arbitrary constant.
3. **CO₂** is a linear conversion of measured energy savings with a cited, configurable emission factor.
4. **PPO does not output confidence** — we show **action entropy** and **reward variance** instead of invented "confidence scores."
5. **XGBoost R²** is recomputed from the training dataset on each `/api/model_stats` call, not hardcoded.
