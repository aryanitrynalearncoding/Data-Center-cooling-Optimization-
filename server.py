import os
import sys

from flask import Flask, jsonify, make_response, request, send_from_directory
from flask_cors import CORS
from flask_socketio import SocketIO

from config import CO2_KG_PER_KWH, DATA_PATH, ENERGY_SCALE, MODEL_DIR, PREDICTION_BAND_STD
from simulation.runner import SimulationRunner
from database import init_db, log_event

app = Flask(__name__, static_folder="dashboard")
CORS(app)
socketio = SocketIO(app, cors_allowed_origins="*", async_mode="eventlet", 
                     ping_timeout=10, ping_interval=5)

runner = None


def _validate_assets():
    required = [
        os.path.join(MODEL_DIR, "temp_model.pkl"),
        os.path.join(MODEL_DIR, "ppo_datacenter_cooling.zip"),
        os.path.join(MODEL_DIR, "vec_normalize.pkl"),
        DATA_PATH,
    ]
    missing = [p for p in required if not os.path.isfile(p)]
    if missing:
        print("FATAL: Missing required model/data files:")
        for p in missing:
            print(f"  - {p}")
        sys.exit(1)


def _init_runner():
    global runner
    try:
        runner = SimulationRunner(socketio=socketio)
        print("Models loaded successfully.")
        print(f"  Features: {runner.env.n_features}")
    except Exception as exc:
        print(f"FATAL: Failed to load ML models: {exc}")
        sys.exit(1)


@app.route("/")
def index():
    resp = make_response(send_from_directory("dashboard", "index.html"))
    resp.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    return resp


@app.route("/api/status")
def status():
    return jsonify(runner.get_status())


@app.route("/api/health")
def health():
    return jsonify(runner.get_health())


@app.route("/api/metrics_audit")
def metrics_audit():
    """Return metric definitions for dashboard review."""
    import simulation.metrics as m
    return jsonify({
        "documentation": m.__doc__,
        "config": {
            "energy_scale": ENERGY_SCALE,
            "co2_kg_per_kwh": CO2_KG_PER_KWH,
            "prediction_band_std": PREDICTION_BAND_STD,
        },
    })


@app.route("/api/model_stats")
def model_stats():
    return jsonify(runner.get_model_stats())


@app.route("/api/episode_history")
def episode_history():
    return jsonify(runner.episode_history)


@app.route("/api/start", methods=["POST"])
def start():
    ok = runner.start()
    return jsonify({"ok": ok, "state": runner.state})


@app.route("/api/stop", methods=["POST"])
def stop():
    runner.stop()
    return jsonify({"ok": True, "state": runner.state})


@app.route("/api/reset", methods=["POST"])
def reset():
    runner.reset_simulation()
    return jsonify({"ok": True, "state": runner.state})


@app.route("/api/safe_mode", methods=["POST"])
def safe_mode():
    ok = runner.safe_mode()
    return jsonify({"ok": ok, "state": runner.state})


@app.route("/api/emergency_shutdown", methods=["POST"])
def emergency_shutdown():
    reason = "Manual emergency shutdown"
    if request.is_json and request.json:
        reason = request.json.get("reason", reason)
    info = runner.emergency_shutdown(reason=reason)
    return jsonify({
        "status": "shutdown",
        "time": info.get("time"),
        "temperature": info.get("temperature"),
        "temperature_c": info.get("temperature_c"),
        "reason": info.get("reason"),
        "state": runner.state,
    })


@app.route("/api/resume", methods=["POST"])
def resume():
    ok = runner.resume()
    return jsonify({"ok": ok, "state": runner.state})


@app.route("/api/history")
def history():
    return jsonify(runner.history[-200:])


@app.route("/api/alerts")
def alerts():
    return jsonify(runner.alert_manager.get_alerts())


@app.route("/api/clear_alerts", methods=["POST"])
def clear_alerts():
    runner.alert_manager.clear_alerts()
    return jsonify({"ok": True})


@app.route("/api/predictions")
def predictions():
    return jsonify(runner.predict_horizon(6))


@app.route("/api/predict_forward", methods=["POST"])
def predict_forward():
    body = request.get_json(silent=True) or {}
    steps = int(body.get("steps", 6))
    obs = body.get("current_obs")
    return jsonify(runner.predict_forward(steps=steps, current_obs=obs))


@app.route("/api/settings", methods=["POST"])
def settings():
    body = request.get_json(silent=True) or {}
    runner.apply_settings(body)
    return jsonify({"ok": True, "settings": body})


@socketio.on("connect")
def on_connect():
    socketio.emit("connected", {"state": runner.state})
    if runner._last_payload:
        socketio.emit("step_update", runner._last_payload)


@app.route("/<path:filename>")
def dashboard_static(filename):
    path = os.path.join("dashboard", filename)
    if os.path.isfile(path):
        return send_from_directory("dashboard", filename)
    return jsonify({"error": "not found"}), 404


if __name__ == "__main__":
    init_db()
    _validate_assets()
    _init_runner()
    if runner.start():
        print("Simulation started (RL agent active).")
    print("Starting at http://localhost:5000")
    socketio.run(app, host="0.0.0.0", port=5000, debug=False, 
                 allow_unsafe_werkzeug=True)
