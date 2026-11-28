# AutoCool AI: Reinforcement Learning for Data Center Cooling Optimization

## 📌 Overview
Data centers consume massive amounts of energy, with cooling systems accounting for a significant portion of that usage. **AutoCool AI** is a simulation-driven project that uses Reinforcement Learning (RL) to optimize data center cooling setpoints dynamically. 

By treating the cooling system as an intelligent agent, the system learns to balance two competing objectives: minimizing energy consumption while strictly maintaining thermal stability under varying server workloads and ambient conditions.

## 🧠 System Architecture
The project is built around a custom simulation environment and a Proximal Policy Optimization (PPO) agent.

*   **Environment:** Simulates server thermal dynamics, heat generation based on workload, and external ambient temperatures. 
*   **State Observations:** Current server temperatures, workload intensity, and ambient conditions.
*   **Action Space:** Continuous adjustment of the cooling setpoint.
*   **Reward Function:** A custom-designed function that heavily penalizes thermal constraint violations (overheating) while rewarding reductions in energy consumption.

## 🛠️ Tech Stack
*   **Language:** Python
*   **Reinforcement Learning:** PPO (via `Stable-Baselines3`)
*   **Environment Simulation:** Custom Gym-style environment, `NumPy`
*   **Data Visualization:** `Matplotlib` *(adjust if you used a different library)*

## 🚀 Key Features
*   **Adaptive Control:** Unlike static cooling systems, the PPO agent dynamically adjusts to real-time state observations.
*   **Custom Reward Shaping:** Engineered a reward function that successfully guides the agent to prioritize thermal safety without sacrificing energy efficiency.
*   **Simulation-Driven:** Allows for rapid, risk-free testing of policy iterations before deploying to physical hardware.

## ⚙️ How to Run

1. **Clone the repository:**
   `git clone https://github.com/aryanitrynalearncoding/Data-Center-cooling-Optimization-.git`

2. **Navigate into the directory:**
   `cd Data-Center-cooling-Optimization-`

3. **Install dependencies:**
   `pip install -r requirements.txt`

4. **Run the training script:**
   `python train.py`

5. **Evaluate the trained agent:**
   `python evaluate.py`

## 🔮 Future Scope
*   Integrating real-world data center telemetry data (IoT sensors) for more realistic state observations.
*   Testing multi-agent RL setups (optimizing individual server racks rather than a global cooling unit).
*   Exploring alternative RL algorithms (e.g., SAC or DDPG) for comparison.
