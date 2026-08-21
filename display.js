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
                    label: this.label
                }));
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
                this.prompterText.style.fontSize = this.fontSize + 'px';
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
        
        this.prompterText.style.fontSize = this.fontSize + 'px';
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
        this.prompterText.style.transform = 'translateY(0%)';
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
        if (totalWords === 0) return 0;
        const fraction = Math.max(0, Math.min(wordProgress, totalWords)) / totalWords;
        return fraction * this.prompterText.offsetHeight;
    }

    renderCurrentPosition() {
        const pixelOffset = this.wordProgressToPixelOffset(this.currentWordProgress);
        this.prompterText.style.transform = `translateY(-${pixelOffset}px)`;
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