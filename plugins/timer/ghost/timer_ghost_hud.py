"""Lightweight always-on-top click-through Ghost HUD for Marust timer SSE."""
from __future__ import annotations

import argparse
import json
import signal
import sys
import threading
import urllib.error
import urllib.request
from pathlib import Path

from PyQt6.QtCore import QObject, QPoint, Qt, QTimer, pyqtSignal
from PyQt6.QtGui import QAction, QActionGroup, QColor, QFont, QIcon, QPainter, QPen, QPixmap
from PyQt6.QtWidgets import (
    QApplication,
    QGraphicsDropShadowEffect,
    QLabel,
    QMenu,
    QSystemTrayIcon,
    QVBoxLayout,
    QWidget,
)

DEFAULT_SSE_URL = "http://127.0.0.1:18770/overlay/timer/clock/events"
DEFAULT_NEXT_SSE_URL = "http://127.0.0.1:18770/overlay/next-title/next/events"
APP_TITLE = "Marust Timer Ghost HUD"
MIN_SCALE = 0.5
MAX_SCALE = 2.0
MIN_OPACITY = 0.3
MAX_OPACITY = 1.0

STATE_COLORS = {
    "running": "#7af6ff",
    "paused": "#ffd166",
    "stopped": "#9aa5b1",
    "time_up": "#ff5c33",
    "offline": "#8b949e",
}


def clamp(value: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, float(value)))


def parse_sse_data_line(line: str) -> dict | None:
    """Parse a single SSE `data: {...}` line into a dict, or return None."""
    if not isinstance(line, str):
        return None
    stripped = line.strip()
    if not stripped.startswith("data:"):
        return None
    raw = stripped[5:].strip()
    if not raw:
        return None
    try:
        parsed = json.loads(raw)
    except ValueError:
        return None
    return parsed if isinstance(parsed, dict) else None


def compute_visual_state(payload: dict | None, connected: bool) -> dict:
    """Map Marust timer SSE payload to display text, title, and color."""
    if not connected:
        return {
            "display": "--:--:--",
            "title": "Marust 接続待機中",
            "color": STATE_COLORS["offline"],
            "badge": "OFFLINE",
        }

    data = payload if isinstance(payload, dict) else {}
    display = str(data.get("display") or "00:00:00")
    title = str(data.get("title") or "").strip()
    category = str(data.get("category") or "").strip()
    state = str(data.get("state") or "stopped").lower()
    mode = str(data.get("mode") or "countdown").lower()
    remaining = data.get("remainingSec")

    is_time_up = state == "running" and (
        mode == "countup" or (isinstance(remaining, (int, float)) and remaining <= 0)
    )

    if is_time_up:
        color = STATE_COLORS["time_up"]
        badge = "TIME UP" if mode != "countup" else "COUNT UP"
    elif state == "paused":
        color = STATE_COLORS["paused"]
        badge = "PAUSED"
    elif state == "running":
        color = STATE_COLORS["running"]
        badge = ""
    else:
        color = STATE_COLORS["stopped"]
        badge = "STOPPED"

    return {
        "display": display,
        "title": title,
        "category": category,
        "color": color,
        "badge": badge,
    }


def compute_top_right_pos(
    avail_x: int,
    avail_y: int,
    avail_w: int,
    avail_h: int,
    win_w: int,
    margin_x: int = 18,
    margin_y: int = 16,
) -> tuple[int, int]:
    """Compute top-right (x, y) inside available screen geometry."""
    x = max(avail_x, avail_x + avail_w - win_w - margin_x)
    y = max(avail_y, avail_y + margin_y)
    return x, y


def load_ui_config(path: Path | None) -> dict:
    """Load persisted HUD UI options with safe defaults."""
    defaults = {
        "clickThrough": True,
        "scale": 1.0,
        "opacity": 0.92,
        "x": None,
        "y": None,
    }
    if not path or not path.exists():
        return defaults
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            return defaults
        out = dict(defaults)
        if isinstance(raw.get("clickThrough"), bool):
            out["clickThrough"] = raw["clickThrough"]
        if isinstance(raw.get("scale"), (int, float)):
            out["scale"] = round(clamp(raw["scale"], MIN_SCALE, MAX_SCALE), 2)
        if isinstance(raw.get("opacity"), (int, float)):
            out["opacity"] = round(clamp(raw["opacity"], MIN_OPACITY, MAX_OPACITY), 2)
        if isinstance(raw.get("x"), int) and isinstance(raw.get("y"), int):
            out["x"] = raw["x"]
            out["y"] = raw["y"]
        return out
    except Exception:
        return defaults


def save_ui_config(path: Path | None, data: dict) -> None:
    """Atomically persist HUD UI options."""
    if not path:
        return
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data), encoding="utf-8")
        tmp.replace(path)
    except Exception:
        pass


class SseBridge(QObject):
    """Background SSE client emitting timer payloads onto the Qt main thread."""

    data_received = pyqtSignal(dict)
    connection_changed = pyqtSignal(bool)

    def __init__(self, url: str = DEFAULT_SSE_URL):
        super().__init__()
        self.url = url
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop_event.clear()
        self._thread = threading.Thread(target=self._run, name="timer-sse", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=0.4)

    def _safe_emit_connection(self, connected: bool) -> None:
        if self._stop_event.is_set():
            return
        try:
            self.connection_changed.emit(connected)
        except RuntimeError:
            pass

    def _safe_emit_data(self, payload: dict) -> None:
        if self._stop_event.is_set():
            return
        try:
            self.data_received.emit(payload)
        except RuntimeError:
            pass

    def _run(self) -> None:
        backoff = 1.0
        while not self._stop_event.is_set():
            try:
                req = urllib.request.Request(
                    self.url,
                    headers={"Accept": "text/event-stream", "Cache-Control": "no-cache"},
                )
                with urllib.request.urlopen(req, timeout=15) as resp:
                    self._safe_emit_connection(True)
                    backoff = 1.0
                    while not self._stop_event.is_set():
                        raw_line = resp.readline()
                        if not raw_line:
                            break
                        line = raw_line.decode("utf-8", errors="replace")
                        parsed = parse_sse_data_line(line)
                        if parsed is not None:
                            self._safe_emit_data(parsed)
            except (urllib.error.URLError, TimeoutError, OSError):
                pass
            except Exception:
                pass
            self._safe_emit_connection(False)
            if self._stop_event.wait(backoff):
                break
            backoff = min(backoff * 1.5, 5.0)


def build_tray_icon() -> QIcon:
    """Generate a crisp cyan clock tray icon in memory."""
    pixmap = QPixmap(64, 64)
    pixmap.fill(Qt.GlobalColor.transparent)
    painter = QPainter(pixmap)
    painter.setRenderHint(QPainter.RenderHint.Antialiasing)
    painter.setBrush(QColor(14, 20, 30, 235))
    painter.setPen(QPen(QColor("#7af6ff"), 5))
    painter.drawEllipse(6, 6, 52, 52)
    painter.setPen(QPen(QColor("#7af6ff"), 5, Qt.PenStyle.SolidLine, Qt.PenCapStyle.RoundCap))
    painter.drawLine(32, 32, 32, 16)
    painter.drawLine(32, 32, 44, 36)
    painter.end()
    return QIcon(pixmap)


class GhostTimerWindow(QWidget):
    """Frameless, always-on-top, click-through transparent timer HUD."""

    config_changed = pyqtSignal(dict)

    def __init__(self, config_path: Path | None = None):
        super().__init__()
        self._config_path = config_path
        self._config_mtime: float = 0.0
        cfg = load_ui_config(config_path)
        self._click_through: bool = cfg["clickThrough"]
        self._scale: float = cfg["scale"]
        self._opacity: float = cfg["opacity"]
        self._custom_pos: tuple[int, int] | None = (
            (cfg["x"], cfg["y"]) if cfg["x"] is not None and cfg["y"] is not None else None
        )
        self._drag_offset: QPoint | None = None
        self._connected = False
        self._last_payload: dict | None = None
        self._next_title: str = ""
        self._next_category: str = ""

        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground, True)
        self.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating, True)
        self._apply_window_flags()
        self.setWindowOpacity(self._opacity)

        self._container = QWidget(self)
        self._container.setObjectName("hudContainer")

        outer = QVBoxLayout(self)
        outer.setContentsMargins(0, 0, 0, 0)
        outer.addWidget(self._container)

        self._inner_layout = QVBoxLayout(self._container)
        self._inner_layout.setSpacing(2)

        self._time_label = QLabel("--:--:--")
        self._time_label.setAlignment(Qt.AlignmentFlag.AlignRight | Qt.AlignmentFlag.AlignVCenter)
        shadow = QGraphicsDropShadowEffect(self._time_label)
        shadow.setBlurRadius(10)
        shadow.setOffset(0, 0)
        shadow.setColor(QColor(0, 0, 0, 200))
        self._time_label.setGraphicsEffect(shadow)
        self._inner_layout.addWidget(self._time_label)

        self._meta_label = QLabel("Marust 接続待機中")
        self._meta_label.setAlignment(Qt.AlignmentFlag.AlignRight | Qt.AlignmentFlag.AlignVCenter)
        self._inner_layout.addWidget(self._meta_label)

        self._next_label = QLabel("")
        self._next_label.setAlignment(Qt.AlignmentFlag.AlignRight | Qt.AlignmentFlag.AlignVCenter)
        self._next_label.setVisible(False)
        self._inner_layout.addWidget(self._next_label)

        self._apply_style_and_scale()
        self._render_state()
        self.adjustSize()
        if self._custom_pos is not None:
            self.move(self._custom_pos[0], self._custom_pos[1])
        else:
            self.move_to_top_right()
        self._record_mtime()

    def _record_mtime(self) -> None:
        if self._config_path and self._config_path.exists():
            try:
                self._config_mtime = self._config_path.stat().st_mtime
            except OSError:
                pass

    def _persist_config(self) -> None:
        data = {
            "clickThrough": self._click_through,
            "scale": round(self._scale, 2),
            "opacity": round(self._opacity, 2),
            "x": self._custom_pos[0] if self._custom_pos else None,
            "y": self._custom_pos[1] if self._custom_pos else None,
        }
        save_ui_config(self._config_path, data)
        self._record_mtime()
        self.config_changed.emit(data)

    def poll_external_config(self) -> None:
        """Reload config if modified externally by Marust timer plugin."""
        if not self._config_path or not self._config_path.exists():
            return
        try:
            mtime = self._config_path.stat().st_mtime
        except OSError:
            return
        if mtime <= self._config_mtime:
            return
        self._config_mtime = mtime
        cfg = load_ui_config(self._config_path)
        self._scale = cfg["scale"]
        self._opacity = cfg["opacity"]
        self.setWindowOpacity(self._opacity)
        if cfg["clickThrough"] != self._click_through:
            self._click_through = cfg["clickThrough"]
            self._apply_window_flags()
        if cfg["x"] is None or cfg["y"] is None:
            self._custom_pos = None
            self._apply_style_and_scale()
            self._render_state()
            self.move_to_top_right()
        else:
            self._custom_pos = (cfg["x"], cfg["y"])
            self._apply_style_and_scale()
            self._render_state()
            self.move(cfg["x"], cfg["y"])
        self.config_changed.emit(cfg)

    def _apply_style_and_scale(self) -> None:
        pad_x = max(8, int(round(14 * self._scale)))
        pad_y = max(4, int(round(8 * self._scale)))
        radius = max(6, int(round(10 * self._scale)))
        self._inner_layout.setContentsMargins(pad_x, pad_y, pad_x, pad_y)
        time_pt = max(12, int(round(24 * self._scale)))
        meta_pt = max(7, int(round(9 * self._scale)))
        self._time_label.setFont(QFont("Cascadia Mono", time_pt, QFont.Weight.Bold))
        self._meta_label.setFont(QFont("Segoe UI", meta_pt, QFont.Weight.DemiBold))
        self._meta_label.setMaximumWidth(int(round(260 * self._scale)))
        self._next_label.setFont(QFont("Segoe UI", meta_pt, QFont.Weight.DemiBold))
        self._next_label.setMaximumWidth(int(round(260 * self._scale)))
        border = (
            f"1px solid rgba(122, 246, 255, 70)"
            if self._click_through
            else "2px dashed rgba(255, 209, 102, 210)"
        )
        bg = "rgba(10, 14, 22, 135)" if self._click_through else "rgba(18, 24, 38, 205)"
        self._container.setStyleSheet(
            f"#hudContainer {{ background-color: {bg}; border: {border}; border-radius: {radius}px; }}"
        )

    def _apply_window_flags(self) -> None:
        flags = (
            Qt.WindowType.FramelessWindowHint
            | Qt.WindowType.WindowStaysOnTopHint
            | Qt.WindowType.Tool
        )
        if self._click_through:
            flags |= Qt.WindowType.WindowTransparentForInput
        was_visible = self.isVisible()
        self.setWindowFlags(flags)
        self.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents, self._click_through)
        self.setCursor(
            Qt.CursorShape.ArrowCursor if self._click_through else Qt.CursorShape.SizeAllCursor
        )
        if was_visible:
            self.show()

    def set_click_through(self, enabled: bool) -> None:
        self._click_through = bool(enabled)
        self._apply_window_flags()
        self._apply_style_and_scale()
        self._render_state()
        self._persist_config()

    def set_scale(self, scale: float) -> None:
        self._scale = round(clamp(scale, MIN_SCALE, MAX_SCALE), 2)
        self._apply_style_and_scale()
        self._render_state()
        if self._custom_pos is None:
            self.move_to_top_right()
        self._persist_config()

    def set_opacity_value(self, opacity: float) -> None:
        self._opacity = round(clamp(opacity, MIN_OPACITY, MAX_OPACITY), 2)
        self.setWindowOpacity(self._opacity)
        self._persist_config()

    def reset_to_top_right(self) -> None:
        self._custom_pos = None
        self.move_to_top_right()
        self._persist_config()

    def move_to_top_right(self) -> None:
        screen = QApplication.primaryScreen()
        if not screen:
            return
        avail = screen.availableGeometry()
        self.adjustSize()
        x, y = compute_top_right_pos(
            avail.x(), avail.y(), avail.width(), avail.height(), self.width()
        )
        self.move(x, y)

    def on_data(self, payload: dict) -> None:
        self._connected = True
        self._last_payload = payload
        self._render_state()

    def on_next_data(self, payload: dict) -> None:
        if isinstance(payload, dict):
            self._next_title = str(payload.get("nextTitle") or "").strip()
            self._next_category = str(payload.get("nextCategory") or "").strip()
            self._render_state()

    def on_connection(self, connected: bool) -> None:
        self._connected = connected
        self._render_state()

    def _render_state(self) -> None:
        vis = compute_visual_state(self._last_payload, self._connected)
        self._time_label.setText(vis["display"])
        self._time_label.setStyleSheet(f"color: {vis['color']}; background: transparent;")

        parts = []
        if not self._click_through:
            parts.append("[移動/ホイール拡縮]")
        if vis["badge"]:
            parts.append(f"[{vis['badge']}]")
        if vis["title"]:
            title = vis["title"]
            if len(title) > 22:
                title = title[:21] + "…"
            parts.append(title)
        if vis.get("category"):
            cat = vis["category"]
            if len(cat) > 18:
                cat = cat[:17] + "…"
            parts.append(f"[{cat}]")
        meta_text = " ".join(parts)
        self._meta_label.setText(meta_text)
        self._meta_label.setVisible(bool(meta_text))
        self._meta_label.setStyleSheet("color: #ffe38a; background: transparent;")

        if self._next_title:
            nt = self._next_title
            if len(nt) > 28:
                nt = nt[:27] + "…"
            next_text = f"NEXT: {nt}"
            if self._next_category:
                next_text += f" [{self._next_category}]"
            self._next_label.setText(next_text)
            self._next_label.setStyleSheet("color: #a7f3d0; background: transparent;")
            self._next_label.setVisible(True)
        else:
            self._next_label.setText("")
            self._next_label.setVisible(False)

        self.adjustSize()
        if self._custom_pos is None:
            self.move_to_top_right()

    def mousePressEvent(self, event) -> None:  # noqa: N802
        if not self._click_through and event.button() == Qt.MouseButton.LeftButton:
            self._drag_offset = event.globalPosition().toPoint() - self.frameGeometry().topLeft()
            event.accept()

    def mouseMoveEvent(self, event) -> None:  # noqa: N802
        if not self._click_through and self._drag_offset is not None:
            pos = event.globalPosition().toPoint() - self._drag_offset
            self.move(pos)
            self._custom_pos = (pos.x(), pos.y())
            event.accept()

    def mouseReleaseEvent(self, event) -> None:  # noqa: N802
        if not self._click_through and self._drag_offset is not None:
            self._drag_offset = None
            self._persist_config()
            event.accept()

    def wheelEvent(self, event) -> None:  # noqa: N802
        if not self._click_through:
            delta = event.angleDelta().y()
            if delta != 0:
                step = 0.08 if delta > 0 else -0.08
                self.set_scale(self._scale + step)
                event.accept()

    def contextMenuEvent(self, event) -> None:  # noqa: N802
        if self._click_through:
            return
        menu = QMenu(self)
        act_lock = QAction("クリック透過に戻す（ゴーストON）", menu)
        act_lock.triggered.connect(lambda: self.set_click_through(True))
        menu.addAction(act_lock)
        act_reset = QAction("右上に戻す", menu)
        act_reset.triggered.connect(self.reset_to_top_right)
        menu.addAction(act_reset)
        menu.exec(event.globalPos())


def setup_tray(app: QApplication, window: GhostTimerWindow) -> QSystemTrayIcon:
    """Create system tray icon with ghost controls."""
    tray = QSystemTrayIcon(build_tray_icon(), app)
    tray.setToolTip(APP_TITLE)
    menu = QMenu()

    act_toggle_vis = QAction("表示 / 非表示", menu)
    act_toggle_vis.triggered.connect(lambda: window.setVisible(not window.isVisible()))
    menu.addAction(act_toggle_vis)

    act_reset_pos = QAction("右上に戻す", menu)
    act_reset_pos.triggered.connect(window.reset_to_top_right)
    menu.addAction(act_reset_pos)

    act_ghost = QAction("クリック透過（OFFで移動・拡縮）", menu)
    act_ghost.setCheckable(True)
    act_ghost.setChecked(window._click_through)
    act_ghost.toggled.connect(window.set_click_through)
    menu.addAction(act_ghost)

    size_menu = menu.addMenu("サイズ")
    size_group = QActionGroup(size_menu)
    size_group.setExclusive(True)
    size_actions = {}
    for label, value in [("極小 (70%)", 0.7), ("小 (85%)", 0.85), ("標準 (100%)", 1.0), ("大 (125%)", 1.25), ("特大 (150%)", 1.5)]:
        act = QAction(label, size_menu)
        act.setCheckable(True)
        if abs(value - window._scale) < 0.05:
            act.setChecked(True)
        act.triggered.connect(lambda _checked=False, v=value: window.set_scale(v))
        size_group.addAction(act)
        size_menu.addAction(act)
        size_actions[value] = act

    opacity_menu = menu.addMenu("透明度")
    opacity_group = QActionGroup(opacity_menu)
    opacity_group.setExclusive(True)
    for label, value in [("100%", 1.0), ("92%（既定）", 0.92), ("75%", 0.75), ("55%", 0.55)]:
        act = QAction(label, opacity_menu)
        act.setCheckable(True)
        if abs(value - window._opacity) < 0.03:
            act.setChecked(True)
        act.triggered.connect(lambda _checked=False, v=value: window.set_opacity_value(v))
        opacity_group.addAction(act)
        opacity_menu.addAction(act)

    def sync_tray_checks(cfg: dict) -> None:
        act_ghost.blockSignals(True)
        act_ghost.setChecked(bool(cfg.get("clickThrough", True)))
        act_ghost.blockSignals(False)

    window.config_changed.connect(sync_tray_checks)

    menu.addSeparator()
    act_quit = QAction("終了", menu)
    act_quit.triggered.connect(app.quit)
    menu.addAction(act_quit)

    tray.setContextMenu(menu)
    tray.activated.connect(
        lambda reason: window.setVisible(not window.isVisible())
        if reason == QSystemTrayIcon.ActivationReason.DoubleClick
        else None
    )
    tray.show()
    return tray


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=APP_TITLE)
    parser.add_argument("--url", default=DEFAULT_SSE_URL, help="Marust timer SSE URL")
    parser.add_argument("--next-url", default="", help="Marust next-title SSE URL")
    parser.add_argument("--config", default="", help="Path to ghost_ui.json")
    parser.add_argument("--smoke-test", action="store_true", help="Create HUD, verify, and exit")
    args = parser.parse_args(argv)

    next_url = args.next_url.strip() if args.next_url else ""
    if not next_url:
        if "/overlay/timer/clock/events" in args.url:
            next_url = args.url.replace("/overlay/timer/clock/events", "/overlay/next-title/next/events")
        else:
            next_url = DEFAULT_NEXT_SSE_URL

    config_path = Path(args.config) if args.config else None

    app = QApplication(sys.argv[:1])
    app.setQuitOnLastWindowClosed(False)

    window = GhostTimerWindow(config_path=config_path)
    tray = setup_tray(app, window)
    bridge = SseBridge(url=args.url)
    bridge.data_received.connect(window.on_data)
    bridge.connection_changed.connect(window.on_connection)

    next_bridge = SseBridge(url=next_url)
    next_bridge.data_received.connect(window.on_next_data)

    signal.signal(signal.SIGINT, lambda *_: app.quit())
    keepalive = QTimer()
    keepalive.start(300)
    keepalive.timeout.connect(window.poll_external_config)

    window.show()
    bridge.start()
    next_bridge.start()

    if args.smoke_test:
        QTimer.singleShot(400, app.quit)

    code = app.exec()
    bridge.stop()
    next_bridge.stop()
    tray.hide()
    return code


if __name__ == "__main__":
    raise SystemExit(main())
