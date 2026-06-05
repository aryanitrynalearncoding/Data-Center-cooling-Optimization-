import smtplib
from datetime import datetime
from email.mime.text import MIMEText

from config import (
    EMAIL_ENABLED,
    EMAIL_FROM,
    EMAIL_TO,
    SMTP_HOST,
    SMTP_PORT,
    SMTP_PASSWORD,
    WARN_THRESHOLD,
    CRIT_THRESHOLD,
    SHUTDOWN_THRESHOLD,
)


class AlertManager:
    INFO = "INFO"
    WARNING = "WARNING"
    CRITICAL = "CRITICAL"
    EMERGENCY = "EMERGENCY"

    def __init__(self, socketio=None):
        self.socketio = socketio
        self._alerts = []
        self._max_alerts = 100
        self._warned = False
        self._crit_warned = False
        self._shutdown_warned = False
        self._overheat_warned = False

    def add_alert(self, level, title, description):
        entry = {
            "level": level,
            "title": title,
            "description": description,
            "timestamp": datetime.utcnow().isoformat() + "Z",
        }
        self._alerts.insert(0, entry)
        self._alerts = self._alerts[: self._max_alerts]

        sound_flag = level == self.CRITICAL
        payload = {**entry, "sound_flag": sound_flag}

        if self.socketio:
            self.socketio.emit("alert", payload)

        if level == self.EMERGENCY and EMAIL_ENABLED:
            self._send_email(title, description)

        return entry

    def get_alerts(self):
        return list(self._alerts)

    def clear_alerts(self):
        self._alerts.clear()
        self._warned = False
        self._crit_warned = False
        self._shutdown_warned = False
        self._overheat_warned = False

    def check(self, T_current, target_temp, done=False):
        delta = T_current - target_temp

        if delta > WARN_THRESHOLD and not self._warned:
            self.add_alert(
                self.WARNING,
                "Temperature Rising — Zone approaching limit",
                f"Current temp {T_current:.3f} exceeds warn band (+{WARN_THRESHOLD}).",
            )
            self._warned = True

        if delta > CRIT_THRESHOLD and not self._crit_warned:
            self.add_alert(
                self.CRITICAL,
                "Critical Temperature — Immediate action required",
                f"Current temp {T_current:.3f} exceeds critical band (+{CRIT_THRESHOLD}).",
            )
            self._crit_warned = True

        if delta > SHUTDOWN_THRESHOLD and not self._shutdown_warned:
            self.add_alert(
                self.EMERGENCY,
                "Auto-shutdown triggered — Temperature critical",
                f"Temperature {T_current:.3f} exceeded shutdown threshold (+{SHUTDOWN_THRESHOLD}).",
            )
            self._shutdown_warned = True

        if done and not self._overheat_warned:
            self.add_alert(
                self.EMERGENCY,
                "Overheat detected — Emergency shutdown initiated",
                "Environment reported done=True due to overheating.",
            )
            self._overheat_warned = True

    def notify_safe_mode(self):
        self.add_alert(
            self.INFO,
            "Safe mode activated",
            "Agent paused; fixed cooling setpoint active.",
        )

    def notify_resumed(self):
        self.add_alert(
            self.INFO,
            "Agent resumed normal operation",
            "RL controller resumed autonomous cooling.",
        )
        self._warned = False
        self._crit_warned = False
        self._shutdown_warned = False
        self._overheat_warned = False

    def notify_episode_complete(self):
        self.add_alert(
            self.INFO,
            "Episode complete — System stable",
            "Simulation episode ended within safe limits.",
        )

    def _send_email(self, title, description):
        try:
            body = (
                f"EMERGENCY: DC Cooling Failure\n\n"
                f"Time: {datetime.utcnow().isoformat()}Z\n"
                f"Alert: {title}\n"
                f"Details: {description}\n"
            )
            msg = MIMEText(body)
            msg["Subject"] = "EMERGENCY: DC Cooling Failure"
            msg["From"] = EMAIL_FROM
            msg["To"] = EMAIL_TO
            with smtplib.SMTP(SMTP_HOST, SMTP_PORT) as server:
                server.starttls()
                if SMTP_PASSWORD:
                    server.login(EMAIL_FROM, SMTP_PASSWORD)
                server.sendmail(EMAIL_FROM, [EMAIL_TO], msg.as_string())
        except Exception as exc:
            print(f"[AlertManager] Email failed: {exc}")
