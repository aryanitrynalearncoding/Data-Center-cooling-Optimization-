import sqlite3
import os
from datetime import datetime

DB_NAME = "autocool.db"

def init_db():
    """Initialize the database and create the table if it doesn't exist."""
    conn = sqlite3.connect(DB_NAME)
    cursor = conn.cursor()
    cursor.execute('''
        CREATE TABLE IF NOT EXISTS simulation_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp TEXT,
            event_type TEXT,
            temperature_c REAL,
            energy_kwh REAL,
            details TEXT
        )
    ''')
    conn.commit()
    conn.close()
    print(f"Database initialized: {os.path.abspath(DB_NAME)}")

def log_event(event_type, temperature_c, energy_kwh, details=""):
    """Insert a new log record into the database."""
    conn = sqlite3.connect(DB_NAME)
    cursor = conn.cursor()
    cursor.execute('''
        INSERT INTO simulation_logs (timestamp, event_type, temperature_c, energy_kwh, details)
        VALUES (?, ?, ?, ?, ?)
    ''', (datetime.utcnow().isoformat(), event_type, temperature_c, energy_kwh, details))
    conn.commit()
    conn.close()

def get_recent_logs(limit=50):
    """Fetch recent logs (useful for a future API endpoint)."""
    conn = sqlite3.connect(DB_NAME)
    cursor = conn.cursor()
    cursor.execute('SELECT * FROM simulation_logs ORDER BY id DESC LIMIT ?', (limit,))
    rows = cursor.fetchall()
    conn.close()
    return rows