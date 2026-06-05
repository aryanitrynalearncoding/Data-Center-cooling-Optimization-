MODEL_DIR = "models"
DATA_PATH = "data/final_dataset_ready.csv"
TARGET_COL = "next_temp"
TEMP_COL = "T_MEAS-0"
COOL_COL = "P_ac-0"
DELTA_SCALE = 0.1
P_AC_MIN = -3.0
P_AC_MAX = 3.0
MAX_STEPS = 200
NOISE_STD = 0.01
COMFORT_BAND = 0.5
ALPHA = 2.0
BETA = 0.05
GAMMA = 50.0
DELTA_R = 1.0
SIM_INTERVAL = 1.5
WARN_THRESHOLD = 1.0
CRIT_THRESHOLD = 1.8
SHUTDOWN_THRESHOLD = 2.5
SAFE_COOLING = 1.5
MAX_COOLING = 3.0
# Energy proxy: kWh per simulation step per unit |P_ac| (documented scaling)
ENERGY_SCALE = 0.1
# CO₂ conversion factor (kg CO₂ per kWh electrical) — UK grid average, configurable
CO2_KG_PER_KWH = 0.233
# XGBoost prediction uncertainty band (standardized temperature units)
PREDICTION_BAND_STD = 0.03
EMAIL_ENABLED = False
EMAIL_TO = "admin@datacenter.com"
EMAIL_FROM = "alerts@datacenter.com"
SMTP_HOST = "smtp.gmail.com"
SMTP_PORT = 587
SMTP_PASSWORD = ""
# Display: map standardized T_MEAS-0 to Celsius for dashboard
DISPLAY_TARGET_C = 24.0
DISPLAY_TEMP_SCALE = 5.0
