const WebSocket = require('ws');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
// Code, never content: these are re-fetched on every load instead of being cached.
const NO_CACHE_EXTENSIONS = new Set(['.html', '.js', '.css']);

// Optional shared secret for the HTTP control API (see /api/control below). Left unset,
// the API is reachable by anyone who can reach the server - which is the same trust level
// the controller page itself already has, so on a closed production network that is a
// deliberate choice rather than an oversight. Set it if the server sits on a network
// where that is not true.
const CONTROL_TOKEN = process.env.CONTROL_TOKEN || null;

// Width, in CSS pixels, of the shared box every display lays the manuscript out in
// before scaling it to its own screen. It decides where the lines break, identically on
// every display, so it is a look-and-feel setting rather than a per-device one - which is
// exactly why it belongs in the server's configuration and not in each display's browser.
// Unset, display.css's own default (the iPad's 820px portrait width) applies.
const REFERENCE_WIDTH = process.env.REFERENCE_WIDTH || null;
// LAN-reachable hostname/IP for this machine, used by the controller to build a
// display.html link/QR code that works from other devices (window.location.hostname
// is "localhost" when the controller itself is opened locally, which other devices can't reach).
const PUBLIC_HOST = process.env.PUBLIC_HOST || null;

// Fingerprint of the files a display actually runs. Sent to displays so they can tell
// whether the code they have in memory is still the code this server is serving: a
// browser (iOS Safari in particular) will happily keep running a cached display.js for
// days, which silently turns "the fix didn't work" into an unfindable bug - the two
// displays then run genuinely different scrolling code. Derived from the file contents,
// so it changes exactly when the code does, with no version number to maintain by hand.
const DISPLAY_ASSETS = ['display.html', 'display.js', 'display.css'];
let buildIdCache = { key: null, id: null };

function getBuildId() {
    const key = DISPLAY_ASSETS.map(f => {
        try {
            const st = fs.statSync(path.join(__dirname, f));
            return `${st.mtimeMs}:${st.size}`;
        } catch (e) {
            return 'missing';
        }
    }).join('|');

    if (buildIdCache.key !== key) {
        const hash = crypto.createHash('sha1');
        DISPLAY_ASSETS.forEach(f => {
            try { hash.update(fs.readFileSync(path.join(__dirname, f))); } catch (e) { /* ignore */ }
        });
        buildIdCache = { key, id: hash.digest('hex').slice(0, 12) };
    }
    return buildIdCache.id;
}

// Create HTTP server for serving static files
const server = http.createServer((req, res) => {
    if (req.url === '/api/config') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            publicHost: PUBLIC_HOST,
            buildId: getBuildId(),
            referenceWidth: REFERENCE_WIDTH
        }));
        return;
    }

    // Plain HTTP control API, so hardware that can only fire off a URL - a Stream Deck
    // key, a network button panel, a shell script - can drive the teleprompter without a
    // browser, without a plugin, and without the controller window having focus. It goes
    // through exactly the same applyCommand() the controller's WebSocket uses, so the two
    // can never behave differently.
    if (req.url.startsWith('/api/control')) {
        handleControlRequest(req, res);
        return;
    }

    let filePath = path.join(__dirname, req.url === '/' ? 'controller.html' : req.url);

    // Security check - prevent directory traversal
    if (!filePath.startsWith(__dirname)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
    }

    const extname = path.extname(filePath).toLowerCase();
    const mimeTypes = {
        '.html': 'text/html',
        '.js': 'text/javascript',
        '.css': 'text/css',
        '.json': 'application/json',
        '.png': 'image/png',
        '.jpg': 'image/jpg',
        '.gif': 'image/gif',
        '.svg': 'image/svg+xml',
        '.wav': 'audio/wav',
        '.mp4': 'video/mp4',
        '.woff': 'application/font-woff',
        '.ttf': 'application/font-ttf',
        '.eot': 'application/vnd.ms-fontobject',
        '.otf': 'application/font-otf',
        '.wasm': 'application/wasm'
    };
    
    const contentType = mimeTypes[extname] || 'application/octet-stream';
    
    fs.readFile(filePath, (error, content) => {
        if (error) {
            if (error.code === 'ENOENT') {
                res.writeHead(404);
                res.end('File not found');
            } else {
                res.writeHead(500);
                res.end('Server error: ' + error.code);
            }
        } else if (NO_CACHE_EXTENSIONS.has(extname)) {
            // Never let a display cache its own code. Without this the browser decides
            // for itself how long to keep display.js, so a controller running new code
            // can end up driving a display running old code - the two then scroll by
            // different rules and slowly diverge, with nothing on either screen to
            // suggest that they aren't running the same program.
            // __BUILD_ID__ is substituted here so the served copy carries the identity
            // of the code it actually is (see getBuildId).
            const body = content.toString('utf-8').split('__BUILD_ID__').join(getBuildId());
            res.writeHead(200, {
                'Content-Type': contentType,
                'Cache-Control': 'no-store, no-cache, must-revalidate',
                'Pragma': 'no-cache',
                'Expires': '0'
            });
            res.end(body, 'utf-8');
        } else {
            res.writeHead(200, { 'Content-Type': contentType });
            res.end(content, 'utf-8');
        }
    });
});

// Create WebSocket server using the same HTTP server
const wss = new WebSocket.Server({ server });

// Store connected clients
const clients = {
    controllers: new Set(),
    displays: new Set()
};

// Individually tracked displays, keyed by a client-persisted id, so the controller can
// show each physical display by name and notice when a specific one drops - not just a
// count. Entries are kept for DISPLAY_RETENTION_MS after disconnecting (shown red in the
// controller) instead of vanishing immediately, since flaky WiFi (e.g. an iPad) can cause
// a display to drop and reconnect within seconds, or need a moment for the operator to notice.
const displayRegistry = new Map(); // clientId -> { clientId, label, status, lastSeen, ws, removeTimer }
const DISPLAY_RETENTION_MS = 5 * 60 * 1000;

// Current state to sync new connections
let currentState = {
    text: '',
    speed: 150,
    fontSize: 48,
    segmentLength: 10 * 60, // 10 minutes in seconds
    segmentMinutes: 10,
    segmentSeconds: 0,
    isPlaying: false,
    isPaused: false,
    currentPosition: 0,
    startTime: null,
    pausedTime: 0,
    mirrorMode: false,
    hideTimer: false,
    onAir: false,
    scheduledStartTime: null
};

// Elapsed active-playback time as a plain duration (ms), computed from the server's own
// clock. Sent to (re)connecting clients instead of the raw startTime timestamp: comparing
// a timestamp from one machine (the server) against Date.now() on another (a display) is
// only correct if their clocks are in sync, which isn't guaranteed - a couple of seconds
// of clock skew on a device (e.g. an iPad) would get baked in as a permanent position
// offset on every reconnect. A duration needs no cross-device clock agreement: the
// receiving device just adds its own further-elapsed local time on top of it.
function getElapsedActiveMs() {
    if (currentState.isPlaying && currentState.startTime) {
        return Date.now() - currentState.startTime;
    }
    return currentState.pausedTime || 0;
}

// Authoritative reading progress, tracked as a word count (not pixels!) with the same
// anchor pattern displays use locally. Deliberately unit-less/width-independent: a pixel
// value only means the same thing on two displays if they render the text with identical
// line-wrapping, which requires forcing every display to the same fixed width - wasting
// space and still breaking if a window gets resized. A word count means the same thing
// everywhere; each display converts it to its own pixel offset locally, by measuring
// where that word actually falls in its own (possibly differently-wrapped) layout.
//
// This also fixes the earlier estimate-on-reconnect problem: without server-side
// tracking, a (re)connecting display could only *estimate* its progress as elapsed-time x
// current-speed, which is wrong as soon as the speed has ever changed mid-session. Every
// reconnect (and with the fast heartbeat, a flaky WiFi display reconnects a lot) would
// then land on a slightly wrong spot. Tracking the true, speed-history-aware progress
// here and sending it directly removes the estimate entirely.
let wordProgressAnchor = 0;
let wordProgressAnchorTime = null;

function getCurrentWordProgress() {
    if (!currentState.isPlaying || wordProgressAnchorTime === null) return wordProgressAnchor;
    const elapsedSeconds = (Date.now() - wordProgressAnchorTime) / 1000;
    const wordsPerSecond = currentState.speed / 60;
    return Math.max(0, wordProgressAnchor + wordsPerSecond * elapsedSeconds);
}

// Freezes the current progress into wordProgressAnchor and moves the anchor to now.
// Must be called (with the OLD speed/isPlaying still in effect) before any change that
// would affect the reading rate going forward - i.e. before flipping isPlaying or speed.
function rebaseWordProgress() {
    wordProgressAnchor = getCurrentWordProgress();
    wordProgressAnchorTime = Date.now();
}

// Heartbeat: a dropped WiFi connection (e.g. an iPad walking out of range) doesn't
// send a TCP FIN, so without this the OS can take minutes to notice the socket is
// dead. Pinging every HEARTBEAT_INTERVAL_MS and terminating anyone who missed the
// previous pong catches it within about two intervals instead.
const HEARTBEAT_INTERVAL_MS = 500;

// Upper bound on how often drift updates are pushed to the controllers.
const DRIFT_BROADCAST_INTERVAL_MS = 1000;
let lastDriftBroadcast = 0;

wss.on('connection', (ws, req) => {
    console.log('New WebSocket connection');

    ws.isAlive = true;
    ws.on('pong', () => {
        ws.isAlive = true;
    });

    ws.on('message', (message) => {
        try {
            const data = JSON.parse(message.toString());
            
            switch (data.type) {
                case 'register':
                    handleRegistration(ws, data);
                    break;
                    
                case 'ping':
                    ws.send(JSON.stringify({ type: 'pong' }));
                    break;

                default:
                    // Everything else is a control command shared with the HTTP API.
                    if (!applyCommand(data, ws)) {
                        console.log('Unknown message type:', data.type);
                    }
            }
        } catch (error) {
            console.error('Error parsing message:', error);
        }
    });
    
    ws.on('close', () => {
        clients.controllers.delete(ws);
        clients.displays.delete(ws);

        if (ws.displayClientId && displayRegistry.has(ws.displayClientId)) {
            const entry = displayRegistry.get(ws.displayClientId);
            // Only mark it lost if this closed socket is still the one on record - an
            // immediate reconnect (new socket) may have already replaced it.
            if (entry.ws === ws) {
                entry.ws = null;
                entry.status = 'disconnected';
                entry.lastSeen = Date.now();
                entry.removeTimer = setTimeout(() => {
                    displayRegistry.delete(ws.displayClientId);
                    broadcastDisplayList();
                }, DISPLAY_RETENTION_MS);
                broadcastDisplayList();
            }
        }

        console.log('WebSocket connection closed');
        broadcastConnectionCount();
    });
    
    ws.on('error', (error) => {
        console.error('WebSocket error:', error);
    });
});

const heartbeatInterval = setInterval(() => {
    wss.clients.forEach(ws => {
        if (ws.isAlive === false) {
            return ws.terminate(); // no pong since the last ping - triggers the 'close' handler above
        }
        ws.isAlive = false;
        ws.ping();
    });
}, HEARTBEAT_INTERVAL_MS);

wss.on('close', () => {
    clearInterval(heartbeatInterval);
});

// Periodic correction while playing: the anchor-based math each display runs locally is
// drift-free *in theory*, but it assumes every device's clock ticks at exactly the same
// real-world rate as the server's. Real hardware clocks don't perfectly agree on rate
// (a few parts per million is normal), so over minutes of continuous playback - with no
// reconnect involved at all - two displays can gradually diverge anyway. Periodically
// re-broadcasting the server's authoritative position lets every display re-anchor to it,
// correcting that drift before it becomes visible instead of letting it accumulate.
const POSITION_SYNC_INTERVAL_MS = 3000;
const positionSyncInterval = setInterval(() => {
    if (!currentState.isPlaying) return;
    broadcastToDisplays({
        type: 'positionSync',
        wordProgress: getCurrentWordProgress(),
        elapsedActiveMs: getElapsedActiveMs()
    });
}, POSITION_SYNC_INTERVAL_MS);

wss.on('close', () => {
    clearInterval(positionSyncInterval);
});


// Translates one control URL into a command and applies it.
//
//   /api/control/start            begin (or resume) scrolling
//   /api/control/pause            hold position
//   /api/control/toggle           pause if running, start if not - one key for both
//   /api/control/reset            back to the top, timer cleared
//   /api/control/speed?value=150  set words per minute outright
//   /api/control/speed?delta=-25  nudge words per minute up or down
//   /api/control/fontsize?value=56   /   ?delta=4
//   /api/control/onair?value=on|off
//   /api/control/reload           force every display to reload its page
//   /api/control/status           read the current state without changing anything
//
// Answers with JSON describing the resulting state, so a script can check what happened;
// a Stream Deck simply ignores the body.
function handleControlRequest(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const command = url.pathname.replace(/^\/api\/control\/?/, '').toLowerCase();
    const params = url.searchParams;

    const reply = (status, body) => {
        res.writeHead(status, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store'
        });
        res.end(JSON.stringify(body));
    };

    if (CONTROL_TOKEN && params.get('token') !== CONTROL_TOKEN) {
        reply(403, { ok: false, error: 'Invalid or missing token' });
        return;
    }

    // Reads ?value= as an absolute setting, or ?delta= as a change relative to the
    // current one, and keeps the result inside the range the controller's slider allows.
    const resolveNumber = (current, min, max) => {
        const raw = params.has('value') ? Number(params.get('value'))
                  : params.has('delta') ? current + Number(params.get('delta'))
                  : NaN;
        if (!Number.isFinite(raw)) return null;
        return Math.round(Math.min(max, Math.max(min, raw)));
    };

    let handled = true;

    switch (command) {
        case 'start':
            applyCommand({ type: 'start' });
            break;

        case 'pause':
            applyCommand({ type: 'pause' });
            break;

        case 'toggle':
            applyCommand({ type: currentState.isPlaying ? 'pause' : 'start' });
            break;

        case 'reset':
            applyCommand({ type: 'reset' });
            break;

        case 'speed': {
            const value = resolveNumber(currentState.speed, SPEED_MIN, SPEED_MAX);
            if (value === null) {
                reply(400, { ok: false, error: 'speed needs ?value= or ?delta=' });
                return;
            }
            applyCommand({ type: 'setSpeed', value });
            break;
        }

        case 'fontsize': {
            const value = resolveNumber(currentState.fontSize, FONT_SIZE_MIN, FONT_SIZE_MAX);
            if (value === null) {
                reply(400, { ok: false, error: 'fontsize needs ?value= or ?delta=' });
                return;
            }
            applyCommand({ type: 'setFontSize', value });
            break;
        }

        case 'onair': {
            const raw = (params.get('value') || 'on').toLowerCase();
            const enabled = !['off', '0', 'false', 'no'].includes(raw);
            applyCommand({ type: 'setOnAir', enabled });
            break;
        }

        case 'reload':
            applyCommand({ type: 'refreshDisplays', mode: 'hard' });
            break;

        case 'status':
            handled = false; // nothing to change, just report below
            break;

        default:
            reply(404, { ok: false, error: `Unknown command "${command}"` });
            return;
    }

    // The controller updates its own buttons when it issues a command itself, so a
    // command that came from somewhere else has to be pushed to it - otherwise its
    // Start button still looks available while the displays are already running.
    if (handled) {
        broadcastToControllers({
            type: 'stateSync',
            state: { ...currentState, elapsedActiveMs: getElapsedActiveMs(), wordProgress: getCurrentWordProgress() }
        });
    }

    reply(200, {
        ok: true,
        command,
        isPlaying: currentState.isPlaying,
        isPaused: currentState.isPaused,
        speed: currentState.speed,
        fontSize: currentState.fontSize,
        onAir: currentState.onAir,
        displays: clients.displays.size
    });
}

// Speed limits mirror the controller's slider, so a command arriving over HTTP cannot
// put the session into a state the controller's own UI could never produce.
const SPEED_MIN = -600;
const SPEED_MAX = 600;
const FONT_SIZE_MIN = 16;
const FONT_SIZE_MAX = 200;

// Every control command the teleprompter understands, in one place. The controller's
// WebSocket connection and the plain HTTP endpoints a Stream Deck calls both come
// through here, so the two can never drift into behaving differently. `ws` is only
// present for commands that genuinely arrive over a socket (a display reporting its
// position); HTTP callers leave it undefined.
// Returns false if the command is unknown, so the caller can report that properly.
function applyCommand(data, ws) {
    switch (data.type) {
        case 'setText':
            currentState.text = data.content;
            broadcastToDisplays({ type: 'setText', content: data.content });
            break;
            
        case 'setSpeed':
            rebaseWordProgress(); // freeze position using the speed that's ending, before it changes
            currentState.speed = data.value;
            broadcastToDisplays({ type: 'setSpeed', value: data.value });
            break;
            
        case 'setFontSize':
            currentState.fontSize = data.value;
            broadcastToDisplays({ type: 'setFontSize', value: data.value });
            break;
            
        case 'setSegmentLength':
            currentState.segmentLength = data.totalSeconds || data.value || 10 * 60; // fallback to 10 minutes
            currentState.segmentMinutes = data.minutes || Math.floor(currentState.segmentLength / 60);
            currentState.segmentSeconds = data.seconds || (currentState.segmentLength % 60);
            broadcastToDisplays({ 
                type: 'setSegmentLength', 
                totalSeconds: currentState.segmentLength,
                minutes: currentState.segmentMinutes,
                seconds: currentState.segmentSeconds
            });
            break;
            
        // Layout-only nudge: tells every display to re-measure its own rendered
        // layout (mode 'soft'), or to fully reload the page (mode 'hard'). Carries
        // no state of its own, so it never has to touch the session on the server.
        // A display reporting where it *thinks* it is. Compared against this
        // server's authoritative position, the difference is the drift that used
        // to be invisible until someone noticed the screens no longer matched.
        // Rate-limited on the way out so a roomful of displays reporting every
        // couple of seconds can't flood the controllers.
        case 'progressReport': {
            const entry = ws.displayClientId && displayRegistry.get(ws.displayClientId);
            if (!entry) break;
            entry.driftWords = currentState.isPlaying
                ? Number((data.wordProgress - getCurrentWordProgress()).toFixed(1))
                : null;
            entry.driftAt = Date.now();
            const now = Date.now();
            if (now - lastDriftBroadcast >= DRIFT_BROADCAST_INTERVAL_MS) {
                lastDriftBroadcast = now;
                broadcastDisplayList();
            }
            break;
        }

        case 'refreshDisplays':
            broadcastToDisplays({
                type: 'refreshDisplays',
                mode: data.mode === 'hard' ? 'hard' : 'soft'
            });
            break;

        case 'setMirrorMode':
            currentState.mirrorMode = data.enabled;
            broadcastToDisplays({ type: 'setMirrorMode', enabled: data.enabled });
            break;
            
        case 'setHideTimer':
            currentState.hideTimer = data.enabled;
            broadcastToDisplays({ type: 'setHideTimer', enabled: data.enabled });
            break;
            
        case 'setOnAir':
            currentState.onAir = data.enabled;
            broadcastToDisplays({ type: 'setOnAir', enabled: data.enabled });
            break;
            
        case 'setScheduledStart':
            currentState.scheduledStartTime = data.scheduledTime;
            broadcastToDisplays({ type: 'setScheduledStart', scheduledTime: data.scheduledTime });
            break;
            
        case 'clearScheduledStart':
            currentState.scheduledStartTime = null;
            broadcastToDisplays({ type: 'clearScheduledStart' });
            break;
            
        case 'start':
            currentState.isPlaying = true;
            currentState.isPaused = false;
            currentState.onAir = true; // Automatically turn on air indicator
            currentState.scheduledStartTime = null; // Clear scheduled start
            currentState.startTime = Date.now() - (currentState.pausedTime || 0);
            wordProgressAnchorTime = Date.now(); // resume tracking scroll position from wherever it was left
            broadcastToDisplays({
                type: 'start', 
                startTime: currentState.startTime,
                pausedTime: currentState.pausedTime
            });
            // Send on air update to displays
            broadcastToDisplays({ type: 'setOnAir', enabled: true });
            // Clear scheduled start on displays
            broadcastToDisplays({ type: 'clearScheduledStart' });
            break;
            
        case 'pause':
            rebaseWordProgress(); // freeze position while isPlaying is still true
            currentState.isPlaying = false;
            currentState.isPaused = true;
            currentState.pausedTime = Date.now() - currentState.startTime;
            broadcastToDisplays({
                type: 'pause',
                pausedTime: currentState.pausedTime
            });
            break;
            
        case 'reset':
            currentState.isPlaying = false;
            currentState.isPaused = false;
            currentState.currentPosition = 0;
            currentState.startTime = null;
            currentState.pausedTime = 0;
            wordProgressAnchor = 0;
            wordProgressAnchorTime = null;
            broadcastToDisplays({ type: 'reset' });
            break;
            
            default:
        return false;
        }
    return true;
}

function handleRegistration(ws, data) {
    if (data.role === 'controller') {
        clients.controllers.add(ws);
        console.log('Controller registered');
        
        // Send current state to new controller
        ws.send(JSON.stringify({
            type: 'stateSync',
            state: { ...currentState, elapsedActiveMs: getElapsedActiveMs() }
        }));

        // Send the current display roster immediately, not just on the next connect/disconnect
        ws.send(JSON.stringify({ type: 'displayList', displays: displayListPayload() }));

    } else if (data.role === 'display') {
        clients.displays.add(ws);

        const clientId = data.clientId || crypto.randomUUID();
        const label = data.label || 'Unknown Display';
        ws.displayClientId = clientId;

        const existing = displayRegistry.get(clientId);
        if (existing && existing.removeTimer) {
            clearTimeout(existing.removeTimer);
        }
        displayRegistry.set(clientId, {
            clientId,
            label,
            status: 'connected',
            lastSeen: Date.now(),
            // The build the display is actually running, and how far its own reading
            // position sits from this server's authoritative one (see progressReport).
            // Both are reported by the display itself and shown in the controller, so a
            // display running stale code or drifting out of sync is visible at a glance
            // rather than something an operator has to notice by eye.
            buildId: data.buildId || null,
            driftWords: null,
            driftAt: null,
            ws,
            removeTimer: null
        });

        console.log('Display registered:', label, clientId);

        // Send current state (and its assigned clientId, in case one was just generated) to the display.
        // wordProgress is the authoritative, speed-history-aware reading progress (see
        // getCurrentWordProgress above) - the display uses it directly instead of
        // estimating from elapsed time x current speed.
        ws.send(JSON.stringify({
            type: 'stateSync',
            state: {
                ...currentState,
                elapsedActiveMs: getElapsedActiveMs(),
                wordProgress: getCurrentWordProgress()
            },
            clientId
        }));

        broadcastDisplayList();
    }

    broadcastConnectionCount();
}

// Shared projection of the roster: what a controller is allowed to see about each
// display (everything except the socket and the internal removal timer).
function displayListPayload() {
    const currentBuild = getBuildId();
    return [...displayRegistry.values()].map(({ clientId, label, status, lastSeen, buildId, driftWords }) => ({
        clientId,
        label,
        status,
        lastSeen,
        buildId,
        // A display whose code predates what this server now serves. It will reload
        // itself, but until it has, its scrolling can't be trusted to match the others'.
        stale: Boolean(buildId) && buildId !== currentBuild,
        driftWords
    }));
}

function broadcastDisplayList() {
    broadcastToControllers({ type: 'displayList', displays: displayListPayload() });
}

function broadcastToDisplays(message) {
    const messageStr = JSON.stringify(message);
    clients.displays.forEach(client => {
        if (client.readyState === WebSocket.OPEN) {
            client.send(messageStr);
        }
    });
}

function broadcastToControllers(message) {
    const messageStr = JSON.stringify(message);
    clients.controllers.forEach(client => {
        if (client.readyState === WebSocket.OPEN) {
            client.send(messageStr);
        }
    });
}

function broadcastConnectionCount() {
    const connectionInfo = {
        type: 'connectionCount',
        controllers: clients.controllers.size,
        displays: clients.displays.size
    };
    
    [...clients.controllers, ...clients.displays].forEach(client => {
        if (client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify(connectionInfo));
        }
    });
}

// Start HTTP server
server.listen(PORT, () => {
    console.log(`HTTP Server running at http://localhost:${PORT}`);
    console.log(`WebSocket Server running on the same port ${PORT}`);
    console.log(`Controller: http://localhost:${PORT}/controller.html`);
    console.log(`Display: http://localhost:${PORT}/display.html`);
});

// Graceful shutdown
process.on('SIGINT', () => {
    console.log('Shutting down servers...');
    wss.close(() => {
        server.close(() => {
            console.log('Servers closed');
            process.exit(0);
        });
    });
});

module.exports = { server, wss };