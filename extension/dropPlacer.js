// Places a window born from a tab dropped on the desktop where the tab was dropped, at the size of the
// window it came from. Wayland clients cannot position their own windows, so the compositor does it.
//
// Mutter shows a drag as a MetaDnDActor in its feedback group; the actor is the dragged preview and knows the
// surface the drag started from. A normal window created by the same process right after that actor goes
// away is the detached tab.
// Timing, measured on Mutter 51:
//  - size and position are applied together at `shown`, when the window is ready. Nothing may move or resize a
//    Wayland window at `window-created`: it is not ready then (window.c: priv->is_ready), Mutter sends a configure
//    before the first commit, the first commit then finds a configure already sent (meta-wayland-xdg-shell.c:
//    has_initial_config), the window is never marked ready and every later commit of its client logs `runtime check
//    failed: (priv->is_ready)` (967 lines in an hour in a test run);
//  - the cost is a short time at the client's default size: the client answers the size request after its first frame.
//    Setting the size in the initial configuration (the `configure` signal, MetaWindowConfig.set_rect) was tried and
//    does not give the size: Mutter 51 sent configure(1, work area height) for it;
//  - Mutter's own placement runs just before `shown` and overrides anything sent earlier.
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {dropGeometry, matchesDrop} from './drop.js';

const DRAG_ACTOR = 'MetaDnDActor';
const DELAY_MS = 500; // a detached tab's window was measured 30–130 ms after the drop

function now() {
    return GLib.get_monotonic_time() / 1000;
}

function originWindow(dragActor) {
    let actor = dragActor.drag_origin;
    while (actor && !actor.meta_window)
        actor = actor.get_parent();
    return actor?.meta_window ?? null;
}

export class DropPlacer {
    constructor() {
        this._drags = new Map();   // drag actor → {pid, originSize}
        this._pending = new Map(); // window → signal ids, until it is shown
        this._drop = null;
        this._feedback = global.compositor.get_feedback_group();
        this._feedbackIds = [
            this._feedback.connect('child-added', (_g, child) => this._dragBegan(child)),
            this._feedback.connect('child-removed', (_g, child) => this._dragEnded(child)),
        ];
        this._createdId = global.display.connect('window-created', (_d, win) => this._windowCreated(win));
    }

    destroy() {
        this._feedbackIds.forEach(id => this._feedback.disconnect(id));
        global.display.disconnect(this._createdId);
        for (const [win, ids] of this._pending)
            ids.forEach(id => win.disconnect(id));
        this._pending.clear();
        this._drags.clear();
        this._drop = null;
    }

    _dragBegan(child) {
        if (GObject.type_name(child.constructor.$gtype) !== DRAG_ACTOR)
            return;
        const win = originWindow(child);
        if (!win)
            return;
        const rect = win.get_frame_rect();
        // A maximized or fullscreen origin has no size worth copying: the new window keeps its default one.
        const floating = win.get_maximize_flags() === 0 && !win.is_fullscreen();
        this._drags.set(child, {
            pid: win.get_pid(),
            originSize: floating ? {width: rect.width, height: rect.height} : null,
        });
    }

    _dragEnded(child) {
        const drag = this._drags.get(child);
        if (!drag)
            return;
        this._drags.delete(child);
        const [x, y] = child.get_transformed_position();
        const [px, py] = global.get_pointer();
        const monitor = global.display.get_monitor_index_for_rect(new Mtk.Rectangle({x: px, y: py, width: 1, height: 1}));
        this._drop = {
            ...drag,
            anchor: {x, y},
            workArea: Main.layoutManager.getWorkAreaForMonitor(monitor),
            at: now(),
        };
    }

    _windowCreated(win) {
        if (win.get_window_type() !== Meta.WindowType.NORMAL || !matchesDrop(this._drop, win.get_pid(), now(), DELAY_MS))
            return;
        const {anchor, workArea, originSize} = this._drop;
        this._drop = null;
        const forget = () => {
            this._pending.get(win)?.forEach(id => win.disconnect(id));
            this._pending.delete(win);
        };
        this._pending.set(win, [
            win.connect('shown', () => {
                forget();
                const rect = win.get_frame_rect();
                const g = dropGeometry({anchor, size: originSize ?? {width: rect.width, height: rect.height}, workArea});
                if (originSize)
                    win.move_resize_frame(true, g.x, g.y, g.width, g.height);
                else
                    win.move_frame(true, g.x, g.y);
            }),
            win.connect('unmanaged', forget),
        ]);
    }
}
