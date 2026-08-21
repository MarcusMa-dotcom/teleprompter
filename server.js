const WebSocket = require('ws');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
// LAN-reachable hostname/IP for this machine, used by the controller to build a
// display.html link/QR code that works from other devices (window.location.hostname
// is "localhost" when the controller itself is opened locally, which other devices can't reach).
const PUBLIC_HOST = process.env.PUBLIC_HOST || null;

// Create HTTP server for serving static files
const server = http.createServer((req, res) => {
    if (req.url === '/api/config') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ publicHost: PUBLIC_HOST }));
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
                    
                case 'ping':
                    ws.send(JSON.stringify({ type: 'pong' }));
                    break;
                    
                default:
                    console.log('Unknown message type:', data.type);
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
        ws.send(JSON.stringify({
            type: 'displayList',
            displays: [...displayRegistry.values()].map(({ clientId, label, status, lastSeen }) => ({
                clientId, label, status, lastSeen
            }))
        }));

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

function broadcastDisplayList() {
    const displays = [...displayRegistry.values()].map(({ clientId, label, status, lastSeen }) => ({
        clientId, label, status, lastSeen
    }));
    broadcastToControllers({ type: 'displayList', displays });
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