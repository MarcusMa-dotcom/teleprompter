// Replaced by the server with a fingerprint of the display code it is serving (see
// getBuildId in server.js). Stays the literal placeholder only when this file is opened
// straight off disk rather than through the server, in which case the check below is
// skipped instead of firing on every load.
const BUILD_ID = '__BUILD_ID__';

class TeleprompterDisplay {
    constructor() {
        this.ws = null;
        this.isPlaying = false;
        this.isPaused = false;
        // Reading progress as a word count (fractional), not a pixel offset. A pixel value
        // only means the same thing on two displays if they wrap text identically, which
        // requires forcing them to the same fixed width. A word count is width-independent -
        // wordProgressToPixelOffset() below converts it to this device's own pixel offset by
        // measuring where that word actually falls in its own (possibly differently-wrapped)
        // layout, so every display can use its full, natural width and still stay in sync,
        // including through a window resize (recomputed fresh every frame).
        this.currentWordProgress = 0;
        this.wordElements = [];
        // Measured layout of THIS device: where each rendered line actually sits
        // inside #prompter-text, and which words fall on it. Rebuilt whenever the
        // text, the font size or the viewport changes (see buildLineIndex()).
        this.lines = [];
        this.wordLine = [];
        this.contentHeight = 0;
        // Factor the reference-width column is scaled by to fill this particular screen.
        this.scale = 1;
        this.resizeTimeout = null;
        this.segmentDuration = 10 * 60 * 1000;
        this.speed = 150;
        // Anchor for drift-free scrolling and the elapsed-time readout: both are always
        // recomputed fresh from LOCAL wall-clock time elapsed since this anchor, never
        // accumulated frame-by-frame (accumulating small per-frame deltas let independent
        // displays slowly drift apart) and never by comparing Date.now() against a
        // timestamp that came from another machine (the server's clock and a display's
        // clock aren't guaranteed to agree, which would bake in a permanent offset).
        // timerBaseElapsedMs/wordProgressAtAnchor are the values *as of* anchorTime; further
        // elapsed time is added locally from there.
        this.wordProgressAtAnchor = 0;
        this.timerBaseElapsedMs = 0;
        this.anchorTime = null;
        this.fontSize = 48;
        this.animationId = null;
        this.timerInterval = null;
        this.progressReportInterval = null;
        this.scheduledStartTime = null;
        this.scheduledCountdownInterval = null;
        this.reconnectAttempts = 0;
        this.maxReconnectAttempts = 5;
        this.reconnectDelay = 1000;

        // Persistent identity for this physical device, so the controller can recognize
        // it across reconnects (WiFi drops, backgrounded-tab reloads) instead of treating
        // every reconnect as a brand new, unrelated display.
        this.clientId = this.getOrCreateClientId();
        this.label = this.detectDeviceLabel();

        this.initializeElements();
        this.applyServerConfig();
        this.connectWebSocket();
        this.bindKeyboardShortcuts();
        
        // Auto-reconnect on connection loss
        this.setupReconnection();
    }

    getOrCreateClientId() {
        const storageKey = 'teleprompter-display-id';
        try {
            let id = localStorage.getItem(storageKey);
            if (!id) {
                id = (crypto.randomUUID && crypto.randomUUID()) ||
                    `${Date.now()}-${Math.random().toString(16).slice(2)}`;
                localStorage.setItem(storageKey, id);
            }
            return id;
        } catch (error) {
            // localStorage unavailable (e.g. private browsing) - fall back to a
            // session-only id; this device just won't be recognized across reloads.
            return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        }
    }

    detectDeviceLabel() {
        const ua = navigator.userAgent || '';
        let device = 'Unknown Device';
        if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) {
            device = 'iPad';
        } else if (/iPhone/.test(ua)) {
            device = 'iPhone';
        } else if (/Macintosh/.test(ua)) {
            device = 'Mac';
        } else if (/Android/.test(ua)) {
            device = 'Android';
        } else if (/Windows/.test(ua)) {
            device = 'Windows PC';
        } else if (/Linux/.test(ua)) {
            device = 'Linux PC';
        }
        // Distinguish multiple devices of the same type by tagging on part of the
        // persistent id, so e.g. two iPads don't show up as identical entries.
        const suffix = this.clientId.slice(-4);
        return `${device} (${suffix})`;
    }

    initializeElements() {
        this.prompterText = document.getElementById('prompter-text');
        this.countdownTimer = document.getElementById('countdown-timer');
        this.elapsedTime = document.getElementById('elapsed-time');
        this.connectionStatus = document.getElementById('connection-status');
        this.statusIndicator = this.connectionStatus.querySelector('.status-indicator');
        this.statusText = this.connectionStatus.querySelector('.status-text');
        this.onAirIndicator = document.getElementById('on-air-indicator');
        this.scheduledCountdown = document.getElementById('scheduled-countdown');
        this.countdownTime = document.getElementById('countdown-time');
        this.countdownTarget = document.getElementById('countdown-target');
        // The visible window the reference-width column is scaled to fill.
        this.textArea = document.querySelector('.text-area');
    }
    
    connectWebSocket() {
        try {
            this.updateConnectionStatus('connecting', 'Connecting...');
            // Construct WebSocket URL dynamically based on current location
            const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
            const wsPort = window.location.port || (window.location.protocol === 'https:' ? 443 : 80);
            const wsUrl = `${wsProtocol}//${window.location.hostname}:${wsPort}`;
            this.ws = new WebSocket(wsUrl);
            
            this.ws.onopen = () => {
                console.log('Connected to WebSocket server');
                this.updateConnectionStatus('connected', 'Connected');
                this.reconnectAttempts = 0;
                
                // Register as display
                this.ws.send(JSON.stringify({
                    type: 'register',
                    role: 'display',
                    clientId: this.clientId,
                    label: this.label,
                    buildId: BUILD_ID
                }));

                this.startProgressReporting();
            };
            
            this.ws.onmessage = (event) => {
                try {
                    const data = JSON.parse(event.data);
                    this.handleMessage(data);
                } catch (error) {
                    console.error('Error parsing message:', error);
                }
            };
            
            this.ws.onclose = () => {
                console.log('WebSocket connection closed');
                this.updateConnectionStatus('disconnected', 'Disconnected');
                this.scheduleReconnect();
            };
            
            this.ws.onerror = (error) => {
                console.error('WebSocket error:', error);
                this.updateConnectionStatus('disconnected', 'Connection Error');
            };
            
        } catch (error) {
            console.error('Failed to connect to WebSocket:', error);
            this.updateConnectionStatus('disconnected', 'Failed to Connect');
            this.scheduleReconnect();
        }
    }
    
    // Picks up the operator's settings from the server, and self-heals against a stale
    // cached copy of this page's own code. The server serves
    // display.* with no-store, but a copy cached before that header existed (or by a
    // proxy on the way) can outlive it - and a display running last week's scrolling
    // code next to one running today's is exactly the kind of divergence that looks
    // like a physics problem and isn't. Reloads at most once per build id, so a copy
    // that genuinely cannot be refreshed reports itself instead of reloading forever.
    async applyServerConfig() {
        if (BUILD_ID === '__BUILD' + '_ID__') return; // opened directly from disk
        try {
            const response = await fetch('/api/config', { cache: 'no-store' });
            const config = await response.json();

            // An operator-chosen line width from the server's configuration overrides the
            // default baked into display.css. Applied before anything is measured, so the
            // very first layout is already the right one.
            if (config.referenceWidth) {
                this.prompterText.style.setProperty('--reference-width', config.referenceWidth);
                this.applyTextLayout();
            }

            if (!config.buildId || config.buildId === BUILD_ID) return;

            if (sessionStorage.getItem('tp-build-reload') === config.buildId) {
                console.warn(`Display is running build ${BUILD_ID}, server serves ${config.buildId}, and a reload did not fix it.`);
                return;
            }
            sessionStorage.setItem('tp-build-reload', config.buildId);
            console.warn(`Stale display code (${BUILD_ID} vs ${config.buildId}) - reloading.`);
            window.location.replace(`${window.location.pathname}?v=${config.buildId}`);
        } catch (error) {
            console.error('Build check failed:', error);
        }
    }

    // Reports this display's own reading position back to the server, which turns the
    // difference to its authoritative position into the drift readout in the controller.
    // Purely diagnostic - nothing about the scrolling depends on it.
    startProgressReporting() {
        clearInterval(this.progressReportInterval);
        this.progressReportInterval = setInterval(() => {
            if (!this.isPlaying || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
            this.ws.send(JSON.stringify({
                type: 'progressReport',
                wordProgress: this.currentWordProgress
            }));
        }, 2000);
    }

    scheduleReconnect() {
        if (this.reconnectAttempts < this.maxReconnectAttempts) {
            this.reconnectAttempts++;
            const delay = this.reconnectDelay * Math.pow(2, this.reconnectAttempts - 1);
            
            this.updateConnectionStatus('connecting', `Reconnecting in ${Math.ceil(delay / 1000)}s...`);
            
            setTimeout(() => {
                this.connectWebSocket();
            }, delay);
        } else {
            this.updateConnectionStatus('disconnected', 'Max reconnect attempts reached');
        }
    }
    
    setupReconnection() {
        // Try to reconnect when the page becomes visible again
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden && (!this.ws || this.ws.readyState !== WebSocket.OPEN)) {
                this.reconnectAttempts = 0;
                this.connectWebSocket();
            }
        });
    }
    
    handleMessage(data) {
        switch (data.type) {
            case 'stateSync':
                this.syncState(data.state);
                break;
                
            case 'setText':
                this.setPrompterText(data.content);
                break;
                
            case 'setSpeed':
                this.rebaseScrollAnchor();
                this.speed = data.value;
                break;
                
            case 'setFontSize':
                this.fontSize = data.value;
                this.applyTextLayout();
                break;
                
            // 'hard' fully reloads the page; a reconnecting display restores the
            // server's authoritative wordProgress in syncState(), so it comes back on the
            // exact same word - at the cost of a moment of blank screen. 'soft' just
            // re-measures this device's layout, which is instant and invisible on air.
            case 'refreshDisplays':
                if (data.mode === 'hard') {
                    window.location.reload();
                } else {
                    this.applyTextLayout();
                }
                break;

            case 'setSegmentLength':
                this.segmentDuration = (data.totalSeconds || data.value || 600) * 1000; // Convert to milliseconds
                this.updateCountdownDisplay();
                break;
                
            case 'setMirrorMode':
                this.setMirrorMode(data.enabled);
                break;
                
            case 'setHideTimer':
                this.setHideTimer(data.enabled);
                break;
                
            case 'setOnAir':
                this.setOnAir(data.enabled);
                break;
                
            case 'setScheduledStart':
                this.setScheduledStart(data.scheduledTime);
                break;
                
            case 'clearScheduledStart':
                this.clearScheduledStart();
                break;
                
            case 'start':
                // data.pausedTime is the elapsed-so-far duration at the resume point
                this.start(data.pausedTime || 0);
                break;
                
            case 'pause':
                this.pause(data.pausedTime);
                break;
                
            case 'reset':
                this.reset();
                break;

            case 'positionSync':
                this.applyPositionSync(data);
                break;

            case 'pong':
                // Heartbeat response
                break;
                
            default:
                console.log('Unknown message type:', data.type);
        }
    }
    
    syncState(state) {
        console.log('Syncing state:', state);
        
        if (state.text) {
            this.setPrompterText(state.text);
        }
        
        this.speed = state.speed;
        this.fontSize = state.fontSize;
        this.segmentDuration = (state.segmentLength || 600) * 1000; // Convert seconds to milliseconds
        
        this.applyTextLayout();
        this.setMirrorMode(state.mirrorMode);
        this.setHideTimer(state.hideTimer);
        this.setOnAir(state.onAir);
        
        if (state.scheduledStartTime) {
            this.setScheduledStart(state.scheduledStartTime);
        } else {
            this.clearScheduledStart();
        }
        
        // This connection (fresh load or reconnect) has no history of the speed changes
        // that already happened this session, so it can't have an accurate tracked
        // progress on its own. Use the server's authoritative wordProgress (which does
        // track the full speed history - see getCurrentWordProgress on the server)
        // instead of starting at 0 or estimating from elapsedTime x current-speed (that
        // estimate is only right if speed was constant for the whole session; if it ever
        // changed, every reconnect would land on a slightly wrong spot - and with the fast
        // heartbeat, a flaky WiFi display reconnects a lot, which looked like continuous
        // drift that only a full Reset fixed). A display that reconnects mid-session (e.g.
        // iOS Safari reloading a backgrounded tab, or a WiFi drop) needs this to land on
        // the exact same spot as displays that stayed connected the whole time.
        this.currentWordProgress = Math.max(0, state.wordProgress || 0);
        const elapsedActiveMs = state.elapsedActiveMs || 0;

        if (state.isPlaying) {
            this.start(elapsedActiveMs);
        } else if (state.isPaused) {
            this.pause(elapsedActiveMs);
        } else {
            this.reset();
        }
        
        this.updateCountdownDisplay();
    }
    
    setPrompterText(text) {
        if (typeof text === 'string') {
            // Convert plain text to paragraphs
            const paragraphs = text.split('\n\n').filter(p => p.trim().length > 0);
            this.prompterText.innerHTML = paragraphs.map(p => `<p>${p.trim()}</p>`).join('');
        } else {
            this.prompterText.innerHTML = text;
        }
        this.wrapWordsForMeasurement();
        this.applyTextLayout();
    }

    // Wraps every word in its own <span>, so wordProgressToPixelOffset() can measure
    // exactly where a given word renders on THIS device. That's what makes sync
    // width-independent: two displays at the same word-progress value each look up that
    // word's real position in their own layout, rather than relying on a shared pixel
    // offset that only lines up if both happen to wrap the text identically.
    wrapWordsForMeasurement() {
        const paragraphs = this.prompterText.querySelectorAll('p');
        paragraphs.forEach(p => {
            const words = (p.textContent || '').trim().split(/\s+/).filter(w => w.length > 0);
            p.innerHTML = words.map(w => `<span class="word">${this.escapeHtml(w)}</span>`).join(' ');
        });
        this.wordElements = Array.from(this.prompterText.querySelectorAll('.word'));
        this.buildLineIndex();
    }

    // Measures this device's own rendered layout: groups the word spans into the lines
    // they actually wrap into here, and records each line's vertical position. This is
    // what makes sync screen-size-independent - a word-progress value is looked up in
    // each device's real layout, so an iPad wrapping the same sentence into more lines
    // than a MacBook still puts the SAME WORD on the reading line at the same moment.
    buildLineIndex() {
        this.lines = [];
        this.wordLine = new Array(this.wordElements.length);
        this.contentHeight = this.prompterText.offsetHeight;
        if (this.wordElements.length === 0) return;

        // offsetTop, not getBoundingClientRect: these have to be layout coordinates in
        // the text's own unscaled reference geometry. Client rects are post-transform, so
        // they would come back multiplied by the display's scale factor, while the offset
        // handed to translateY is applied before that scale.
        const baseTop = this.prompterText.offsetTop;
        const tops = this.wordElements.map(el => el.offsetTop - baseTop);

        let current = null;
        tops.forEach((top, i) => {
            // Words on the same rendered line share a top; > 1px means a new line
            // (or a new paragraph, whose gap is absorbed into the previous line's span).
            if (current === null || top > current.top + 1) {
                current = { top, firstWord: i, wordCount: 0 };
                this.lines.push(current);
            }
            current.wordCount++;
            this.wordLine[i] = this.lines.length - 1;
        });
    }

    // Sizes the text so that every display wraps the manuscript into the SAME lines, then
    // re-measures and re-renders.
    //
    // Matching each display's word-progress is not by itself enough to make two screens
    // look alike: if a narrow display breaks a sentence into more, shorter lines than a
    // wide one, both correctly show the current word at the reading mark, but everything
    // around it sits differently - which reads to an operator as the displays having
    // drifted apart, even though their positions agree to the word.
    //
    // The fix is to make the line breaks themselves identical: the paragraph measure is
    // fixed in ems (--measure in display.css), so at equal font sizes every display
    // produces an identical column. A device too narrow for that measure scales its font
    // down to fit instead of re-wrapping - a smaller page that reads exactly the same,
    // rather than a same-sized page that breaks in different places. The controller's
    // font size therefore acts as the requested maximum.
    applyTextLayout() {
        const style = getComputedStyle(this.prompterText);
        const referenceWidth = parseFloat(style.getPropertyValue('--reference-width')) || 820;

        // The manuscript is always laid out at the reference width and the controller's
        // font size, whatever this screen happens to be - so the line breaks are decided
        // once, identically for every display. Only the finished column is then scaled to
        // fit the actual screen, and scaling cannot move a word onto a different line.
        this.prompterText.style.fontSize = this.fontSize + 'px';

        const available = this.textArea.clientWidth;
        this.scale = available > 0 ? available / referenceWidth : 1;

        if (this.wordElements.length === 0) {
            this.renderCurrentPosition();
            return;
        }
        this.buildLineIndex();
        this.renderCurrentPosition();
    }

    escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }
    
    setMirrorMode(enabled) {
        if (enabled) {
            document.body.classList.add('mirror-mode');
        } else {
            document.body.classList.remove('mirror-mode');
        }
    }
    
    setHideTimer(enabled) {
        const timerDisplay = document.querySelector('.timer-display');
        if (enabled) {
            timerDisplay.style.display = 'none';
        } else {
            timerDisplay.style.display = 'flex';
        }
    }
    
    setOnAir(enabled) {
        if (enabled) {
            this.onAirIndicator.classList.add('active');
        } else {
            this.onAirIndicator.classList.remove('active');
        }
    }
    
    setScheduledStart(scheduledTime) {
        this.scheduledStartTime = scheduledTime;
        const targetDate = new Date(scheduledTime);
        this.countdownTarget.textContent = `Starting at: ${targetDate.toLocaleTimeString()}`;
        
        this.scheduledCountdown.classList.add('active');
        this.startScheduledCountdown();
    }
    
    clearScheduledStart() {
        this.scheduledStartTime = null;
        this.scheduledCountdown.classList.remove('active');
        this.stopScheduledCountdown();
    }
    
    startScheduledCountdown() {
        this.stopScheduledCountdown(); // Clear any existing interval
        
        this.scheduledCountdownInterval = setInterval(() => {
            const now = Date.now();
            const timeRemaining = this.scheduledStartTime - now;
            
            if (timeRemaining <= 0) {
                // Time's up - start the prompter automatically
                this.clearScheduledStart();
                this.autoStart();
                return;
            }
            
            // Update countdown display
            const hours = Math.floor(timeRemaining / (1000 * 60 * 60));
            const minutes = Math.floor((timeRemaining % (1000 * 60 * 60)) / (1000 * 60));
            const seconds = Math.floor((timeRemaining % (1000 * 60)) / 1000);
            
            this.countdownTime.textContent = 
                `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
        }, 1000);
    }
    
    stopScheduledCountdown() {
        if (this.scheduledCountdownInterval) {
            clearInterval(this.scheduledCountdownInterval);
            this.scheduledCountdownInterval = null;
        }
    }
    
    autoStart() {
        // Simulate receiving a start message from the server - nothing has elapsed yet
        this.start(0);
    }

    // elapsedMs: how much active-playback time has already passed, as a plain duration
    // (never a cross-machine timestamp - see the anchor fields' comment in the constructor).
    start(elapsedMs = 0) {
        this.isPlaying = true;
        this.isPaused = false;

        // Anchor scrolling and the timer to the current LOCAL wall-clock time, not to
        // whatever the last animation frame happened to be.
        this.anchorTime = Date.now();
        this.wordProgressAtAnchor = this.currentWordProgress;
        this.timerBaseElapsedMs = elapsedMs;

        this.startScrolling();
        this.startTimer();
    }

    // elapsedMs: the server's authoritative elapsed-time duration as of this pause, if
    // known (from a 'pause' or stateSync message) - preferred over our own local estimate
    // since it doesn't depend on exactly when this display received the message.
    pause(elapsedMs) {
        this.rebaseScrollAnchor();
        this.isPlaying = false;
        this.isPaused = true;
        if (typeof elapsedMs === 'number') {
            this.timerBaseElapsedMs = elapsedMs;
        }

        this.stopScrolling();
        this.stopTimer();

        // stopScrolling() cancels the animation loop that normally applies currentWordProgress
        // to the DOM, so if the position was just set (e.g. syncState() restoring a paused
        // display after a reconnect) it still needs to be rendered here explicitly.
        this.renderCurrentPosition();
    }

    reset() {
        this.isPlaying = false;
        this.isPaused = false;
        this.currentWordProgress = 0;
        this.wordProgressAtAnchor = 0;
        this.timerBaseElapsedMs = 0;
        this.anchorTime = null;

        this.stopScrolling();
        this.stopTimer();

        // Reset text position to starting position (below screen)
        this.renderCurrentPosition();
        this.updateDisplay();
    }

    // Freezes the current reading progress and elapsed time, and moves the anchor to now,
    // so speed changes and pauses don't need to replay accumulated time from an old
    // reference point.
    rebaseScrollAnchor() {
        if (!this.isPlaying || this.anchorTime === null) return;
        const elapsedSinceAnchor = Date.now() - this.anchorTime;
        this.currentWordProgress = Math.max(0, this.computeWordProgress());
        this.wordProgressAtAnchor = this.currentWordProgress;
        this.timerBaseElapsedMs += elapsedSinceAnchor;
        this.anchorTime = Date.now();
    }

    // Periodic correction from the server (see positionSync on the server): re-anchors to
    // the server's authoritative reading progress/elapsed time. The anchor-based math is
    // drift-free in theory, but only if this device's clock ticks at exactly the same
    // real-world rate as the server's, which isn't guaranteed - this snaps away whatever
    // small gap has accumulated before it becomes visible, without needing a reconnect.
    applyPositionSync(data) {
        if (!this.isPlaying) return; // paused/stopped text isn't moving - nothing to correct
        this.currentWordProgress = Math.max(0, data.wordProgress || 0);
        this.wordProgressAtAnchor = this.currentWordProgress;
        this.timerBaseElapsedMs = data.elapsedActiveMs || 0;
        this.anchorTime = Date.now();
    }

    computeWordProgress() {
        // Deliberately NOT clamped to >= 0 here: startScrolling() needs the raw
        // (possibly negative) value to detect "rewound past the start" and rebase.
        const elapsedSeconds = (Date.now() - this.anchorTime) / 1000;
        const wordsPerSecond = this.speed / 60; // 0 = stopped, negative = rewind
        return this.wordProgressAtAnchor + wordsPerSecond * elapsedSeconds;
    }

    // Converts a word-progress value into a pixel offset for THIS device, by measuring
    // where that fraction of the way through the text actually falls in this device's own
    // rendered layout (this.prompterText.offsetHeight reflects its real line-wrapping,
    // whatever the current viewport width is) - this is what keeps two displays with
    // different widths (or a resized window) showing the same line, instead of requiring
    // them to render identically.
    wordProgressToPixelOffset(wordProgress) {
        const totalWords = this.wordElements.length;
        if (totalWords === 0 || this.lines.length === 0) return 0;

        const clamped = Math.max(0, Math.min(wordProgress, totalWords));
        if (clamped >= totalWords) return this.contentHeight;

        // Interpolate *within the line* the current word sits on, rather than across the
        // whole text: that keeps the motion continuous while making the position exact at
        // every line boundary. A flat "fraction of total height" estimate instead assumes
        // words are spread evenly down the page, which is only true if every display wraps
        // the text identically - it was the reason a narrower screen ran ahead of or behind
        // a wider one, by a gap that grew and shrank through the script.
        const line = this.lines[this.wordLine[Math.floor(clamped)]];
        const nextLine = this.lines[this.wordLine[Math.floor(clamped)] + 1];
        const lineEnd = nextLine ? nextLine.top : this.contentHeight;
        const t = Math.max(0, Math.min(1, (clamped - line.firstWord) / line.wordCount));
        return line.top + (lineEnd - line.top) * t;
    }

    // scale() first, then the centring shift and the scroll offset: written in this
    // order the two translates are expressed in the text's own reference pixels and get
    // scaled along with it, so the column stays centred and the word the offset points at
    // lands exactly on the reading mark at any scale.
    renderCurrentPosition() {
        const pixelOffset = this.wordProgressToPixelOffset(this.currentWordProgress);
        this.prompterText.style.transform =
            `scale(${this.scale}) translateX(-50%) translateY(-${pixelOffset}px)`;
    }

    startScrolling() {
        // Progress is recomputed from scratch every frame using the anchor and the
        // current wall-clock time (Date.now()), rather than accumulated frame-by-frame.
        // Accumulating small per-frame deltas let independently-running displays
        // (e.g. an iPad and a MacBook) slowly drift apart; deriving progress fresh from
        // absolute time each frame makes that drift impossible.
        const scroll = () => {
            if (!this.isPlaying) return;

            const rawProgress = this.computeWordProgress();
            if (rawProgress <= 0) {
                // Hit the start of the text while rewinding - rebase here so a later
                // speed change doesn't have to "pay off" the overshoot before resuming.
                this.currentWordProgress = 0;
                this.wordProgressAtAnchor = 0;
                this.anchorTime = Date.now();
            } else {
                this.currentWordProgress = rawProgress;
            }

            this.renderCurrentPosition();

            this.animationId = requestAnimationFrame(scroll);
        };

        this.animationId = requestAnimationFrame(scroll);
    }
    
    stopScrolling() {
        if (this.animationId) {
            cancelAnimationFrame(this.animationId);
            this.animationId = null;
        }
    }
    
    startTimer() {
        this.timerInterval = setInterval(() => {
            this.updateDisplay();
        }, 1000);
    }
    
    stopTimer() {
        if (this.timerInterval) {
            clearInterval(this.timerInterval);
            this.timerInterval = null;
        }
    }
    
    updateDisplay() {
        const elapsed = this.isPlaying
            ? this.timerBaseElapsedMs + (Date.now() - this.anchorTime)
            : this.timerBaseElapsedMs;
        const remaining = Math.max(0, this.segmentDuration - elapsed);

        this.updateCountdownDisplay(remaining);
        this.updateElapsedDisplay(elapsed);
    }
    
    updateCountdownDisplay(remaining = this.segmentDuration) {
        const minutes = Math.floor(remaining / 60000);
        const seconds = Math.floor((remaining % 60000) / 1000);
        
        this.countdownTimer.textContent = `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
        
        // Update timer color based on remaining time
        this.countdownTimer.className = '';
        if (remaining < 60000) {
            this.countdownTimer.classList.add('danger');
        } else if (remaining < 300000) {
            this.countdownTimer.classList.add('warning');
        }
    }
    
    updateElapsedDisplay(elapsed) {
        const minutes = Math.floor(elapsed / 60000);
        const seconds = Math.floor((elapsed % 60000) / 1000);
        
        this.elapsedTime.textContent = `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
    }
    
    updateConnectionStatus(status, text) {
        this.statusIndicator.className = `status-indicator ${status}`;
        this.statusText.textContent = text;
    }
    
    bindKeyboardShortcuts() {
        document.addEventListener('keydown', (e) => {
            // F11 or F for fullscreen
            if (e.key === 'F11' || e.key === 'f' || e.key === 'F') {
                e.preventDefault();
                this.toggleFullscreen();
            }
            
            // Escape to exit fullscreen
            if (e.key === 'Escape') {
                if (document.fullscreenElement) {
                    document.exitFullscreen();
                }
            }
        });
        
        // A resize or an iPad rotation re-wraps the text, so the measured layout has to
        // be taken again - debounced, because iOS fires these in bursts while rotating.
        const scheduleRemeasure = () => {
            clearTimeout(this.resizeTimeout);
            this.resizeTimeout = setTimeout(() => this.applyTextLayout(), 150);
        };
        window.addEventListener('resize', scheduleRemeasure);
        window.addEventListener('orientationchange', scheduleRemeasure);
        // iOS Safari collapses/expands its toolbars without always firing a window
        // resize, which changes the usable height underneath the text.
        if (window.visualViewport) {
            window.visualViewport.addEventListener('resize', scheduleRemeasure);
        }

        // Handle fullscreen change
        document.addEventListener('fullscreenchange', () => {
            if (document.fullscreenElement) {
                document.body.classList.add('fullscreen');
            } else {
                document.body.classList.remove('fullscreen');
            }
        });
    }
    
    toggleFullscreen() {
        if (!document.fullscreenElement) {
            document.documentElement.requestFullscreen().catch(err => {
                console.error('Error attempting to enable fullscreen:', err);
            });
        } else {
            document.exitFullscreen();
        }
    }
}

// Initialize display when page loads
document.addEventListener('DOMContentLoaded', () => {
    new TeleprompterDisplay();
});