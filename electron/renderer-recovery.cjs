/**
 * Window recovery: when the page's renderer process dies, Electron keeps the
 * window open with nothing but its background color — a black screen with no
 * way out except a manual reload. The server and the stored session are
 * untouched by that, so loading the same page again is always safe.
 *
 * Every crash is logged with Chromium's reason, so a recurring cause can be
 * found afterwards. The first reload is immediate; crashes that keep coming
 * wait longer each time, so a page that dies on load never becomes a tight
 * loop and the window still recovers once the cause is gone.
 */
const QUIET_MS = 60_000;
const MAX_DELAY_MS = 30_000;

/** 0 for the first crash in a quiet minute, then 2s, 4s, 8s … capped. */
function retryDelay(recentCrashes) {
	return recentCrashes <= 1 ? 0 : Math.min(MAX_DELAY_MS, 1000 * 2 ** (recentCrashes - 1));
}

function attachRendererRecovery(win, { log, now = Date.now, schedule = setTimeout, freeMemoryMB = () => null }) {
	let crashes = 0;
	let lastCrash = -Infinity;
	let pending = false;
	win.webContents.on("render-process-gone", (_event, details) => {
		if (win.isDestroyed()) return;
		const at = now();
		// The gap must outlast the longest wait, or a slow loop would look quiet.
		crashes = at - lastCrash > QUIET_MS ? 1 : crashes + 1;
		lastCrash = at;
		const free = freeMemoryMB();
		log(`renderer gone: reason=${details?.reason} exitCode=${details?.exitCode} recent=${crashes}${free === null ? "" : ` freeMemoryMB=${free}`}`);
		if (pending) return;
		pending = true;
		// Never reload inside the event itself: Chromium is still tearing the
		// dead process down at that point.
		schedule(() => {
			pending = false;
			if (win.isDestroyed()) return;
			// A manual reload may have brought the page back during the wait.
			if (!win.webContents.isCrashed()) return;
			log("renderer gone: reloading the window");
			win.webContents.reload();
		}, retryDelay(crashes));
	});
}

module.exports = { attachRendererRecovery, retryDelay };
