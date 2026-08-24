class TeleprompterController {
    constructor() {
        this.ws = null;
        this.isPlaying = false;
        this.isPaused = false;
        this.currentPosition = 0;
        this.startTime = null;
        this.pausedTime = 0;
        this.segmentDuration = 10 * 60 * 1000;
        this.speed = 150;
        this.fontSize = 48;
        this.timerInterval = null;
        this.reconnectAttempts = 0;
        this.maxReconnectAttempts = 5;
        this.reconnectDelay = 1000;
        this.publicHost = null;
        this.knownDisplays = [];
        this.hasRestoredServerState = false;

        this.initializeElements();
        this.bindEvents();
        this.connectWebSocket();
        this.updateDurationCalculations();
        this.loadPublicHost().then(() => {
            // Pre-fill with the saved override, or otherwise today's best guess - editable
            // in place if it's ever wrong (e.g. the machine's IP changed since the
            // container was last started).
            this.serverHostOverrideInput.value = this.getDisplayHostname();
            this.updateDisplayUrl();
        });

        // Re-render periodically so "disconnected Xm ago" labels keep advancing
        // even when no new displayList message has arrived.
        setInterval(() => this.renderDisplaysRoster(this.knownDisplays), 15000);
    }

    async loadPublicHost() {
        try {
            const response = await fetch('/api/config');
            const config = await response.json();
            this.publicHost = config.publicHost;
        } catch (error) {
            console.error('Failed to load server config:', error);
        }
    }

    getDisplayHostname() {
        // A manual override always wins: the server's PUBLIC_HOST is baked in at
        // container start and goes stale if the machine's LAN IP ever changes (e.g.
        // after a reboot, since --restart just revives the container with its old
        // env vars rather than re-detecting anything) - the operator can fix that
        // themselves here, instantly, without needing the container restarted.
        const override = this.getServerHostOverride();
        if (override) return override;

        const currentHostname = window.location.hostname;
        const isLocal = currentHostname === 'localhost' || currentHostname === '127.0.0.1';
        return (isLocal && this.publicHost) ? this.publicHost : currentHostname;
    }

    getServerHostOverride() {
        try {
            return (localStorage.getItem('teleprompter-server-host-override') || '').trim();
        } catch (error) {
            return '';
        }
    }

    setServerHostOverride(value) {
        try {
            const trimmed = (value || '').trim();
            if (trimmed) {
                localStorage.setItem('teleprompter-server-host-override', trimmed);
            } else {
                localStorage.removeItem('teleprompter-server-host-override');
            }
        } catch (error) {
            console.error('Failed to save server host override:', error);
        }
    }
    
    initializeElements() {
        this.displaysRoster = document.getElementById('displays-roster');
        this.qrcodeContainer = document.getElementById('display-qrcode');
        this.serverHostOverrideInput = document.getElementById('server-host-override');
        this.fileUpload = document.getElementById('file-upload');
        this.clearBtn = document.getElementById('clear-text');
        this.speedControl = document.getElementById('speed-control');
        this.speedDisplay = document.getElementById('speed-display');
        this.segmentMinutesInput = document.getElementById('segment-minutes');
        this.segmentSecondsInput = document.getElementById('segment-seconds');
        this.reloadDisplaysBtn = document.getElementById('reload-displays');
        this.fontSizeControl = document.getElementById('font-size');
        this.fontSizeDisplay = document.getElementById('font-size-display');
        this.mirrorModeCheckbox = document.getElementById('mirror-mode');
        this.hideTimerCheckbox = document.getElementById('hide-timer');
        this.onAirModeCheckbox = document.getElementById('on-air-mode');
        this.scheduledStartInput = document.getElementById('scheduled-start');
        this.clearScheduleBtn = document.getElementById('clear-schedule');
        this.scheduleInfo = document.getElementById('schedule-info');
        this.startBtn = document.getElementById('start-btn');
        this.pauseBtn = document.getElementById('pause-btn');
        this.resetBtn = document.getElementById('reset-btn');
        this.textPreview = document.getElementById('text-preview');
        this.wordCount = document.getElementById('word-count');
        this.expectedDuration = document.getElementById('expected-duration');
        this.durationDiff = document.getElementById('duration-diff');
        this.diffValue = document.getElementById('diff-value');
        this.segmentTimer = document.getElementById('segment-timer');
        this.elapsedTimer = document.getElementById('elapsed-timer');
        this.connectionStatus = document.getElementById('connection-status');
        this.statusIndicator = this.connectionStatus.querySelector('.status-indicator');
        this.statusText = this.connectionStatus.querySelector('.status-text');
        this.displayUrl = document.getElementById('display-url');
        this.copyUrlBtn = document.getElementById('copy-url');
        this.formatBtn = document.getElementById('format-text');
        this.formattingOptions = document.getElementById('formatting-options');
        this.autoFormatCheckbox = document.getElementById('auto-format');
        this.formatCapsCheckbox = document.getElementById('format-caps');
        this.formatSentencesCheckbox = document.getElementById('format-sentences');
        this.formatParagraphsCheckbox = document.getElementById('format-paragraphs');
        this.formatPunctuationCheckbox = document.getElementById('format-punctuation');
        this.formatNumbersCheckbox = document.getElementById('format-numbers');
    }
    
    bindEvents() {
        this.serverHostOverrideInput.addEventListener('input', (e) => {
            this.setServerHostOverride(e.target.value);
            this.updateDisplayUrl();
        });
        this.fileUpload.addEventListener('change', (e) => this.handleFileUpload(e));
        this.clearBtn.addEventListener('click', () => this.clearText());
        this.speedControl.addEventListener('input', (e) => this.updateSpeed(e.target.value));
        this.segmentMinutesInput.addEventListener('input', () => this.updateSegmentLength());
        this.segmentSecondsInput.addEventListener('input', () => this.updateSegmentLength());
        this.fontSizeControl.addEventListener('input', (e) => this.updateFontSize(e.target.value));
        this.reloadDisplaysBtn.addEventListener('click', () => this.reloadDisplays());
        this.mirrorModeCheckbox.addEventListener('change', (e) => this.updateMirrorMode(e.target.checked));
        this.hideTimerCheckbox.addEventListener('change', (e) => this.updateHideTimer(e.target.checked));
        this.onAirModeCheckbox.addEventListener('change', (e) => this.updateOnAir(e.target.checked));
        this.scheduledStartInput.addEventListener('change', () => this.updateScheduledStart());
        this.clearScheduleBtn.addEventListener('click', () => this.clearScheduledStart());
        this.startBtn.addEventListener('click', () => this.start());
        this.pauseBtn.addEventListener('click', () => this.pause());
        this.resetBtn.addEventListener('click', () => this.reset());
        this.copyUrlBtn.addEventListener('click', () => this.copyDisplayUrl());
        this.formatBtn.addEventListener('click', () => this.formatTextForTeleprompter());
        
        // Initially show formatting options
        this.formattingOptions.style.display = 'block';
        
        // Text preview updates
        this.textPreview.addEventListener('input', () => {
            this.sendTextUpdate();
            this.updateDurationCalculations();
        });
        
        // Prevent form submission on enter
        this.textPreview.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && e.ctrlKey) {
                e.preventDefault();
                this.start();
            }
        });

        // Speed/pause keyboard shortcuts: j = slower, k = pause/resume, l = faster
        document.addEventListener('keydown', (e) => this.handleShortcutKeys(e));
    }

    handleShortcutKeys(e) {
        if (e.repeat) return; // ignore OS key-autorepeat while a key is held down

        const target = e.target;
        const textInputTypes = ['text', 'number', 'email', 'search', 'tel', 'url', 'password', 'datetime-local'];
        const isEditable = target.isContentEditable ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            (target.tagName === 'INPUT' && textInputTypes.includes(target.type));
        if (isEditable) return;

        switch (e.key.toLowerCase()) {
            case 'j':
                e.preventDefault();
                this.adjustSpeed(-1);
                break;
            case 'k':
                e.preventDefault();
                this.togglePause();
                break;
            case 'l':
                e.preventDefault();
                this.adjustSpeed(1);
                break;
        }
    }

    adjustSpeed(delta) {
        const min = parseInt(this.speedControl.min);
        const max = parseInt(this.speedControl.max);
        const newSpeed = Math.min(max, Math.max(min, this.speed + delta));
        this.speedControl.value = newSpeed;
        this.updateSpeed(newSpeed);
    }

    togglePause() {
        if (this.isPlaying) {
            this.pause();
        } else {
            this.start();
        }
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
                
                // Register as controller
                this.ws.send(JSON.stringify({
                    type: 'register',
                    role: 'controller'
                }));
                
                // Send initial state
                this.sendInitialState();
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
    
    sendMessage(message) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify(message));
        }
    }
    
    sendInitialState() {
        // Send current text content
        this.sendTextUpdate();
        
        // Send all current settings
        this.sendMessage({ type: 'setSpeed', value: this.speed });
        this.sendMessage({ type: 'setFontSize', value: this.fontSize });
        this.updateSegmentLength(); // This will send the segment length
        this.sendMessage({ type: 'setMirrorMode', enabled: this.mirrorModeCheckbox.checked });
        this.sendMessage({ type: 'setHideTimer', enabled: this.hideTimerCheckbox.checked });
        this.sendMessage({ type: 'setOnAir', enabled: this.onAirModeCheckbox.checked });
        
        // Send scheduled start if set
        if (this.scheduledStartInput.value) {
            this.updateScheduledStart();
        }
    }
    
    handleMessage(data) {
        switch (data.type) {
            case 'stateSync':
                // Normally the controller is the source of truth (it's the one sending
                // setText/setSpeed/etc.), so later syncs are ignored. But right after a
                // page load/refresh the controller has nothing yet, so the very first
                // sync is used to restore the manuscript and settings from the server
                // instead of losing them.
                if (!this.hasRestoredServerState) {
                    this.hasRestoredServerState = true;
                    this.restoreServerState(data.state);
                }
                break;
                
            case 'pong':
                // Heartbeat response
                break;
                
            case 'connectionCount':
                this.updateConnectionInfo(data);
                break;

            case 'displayList':
                this.renderDisplaysRoster(data.displays);
                break;

            default:
                console.log('Unknown message type:', data.type);
        }
    }

    restoreServerState(state) {
        if (!state) return;

        if (state.text) {
            this.textPreview.innerHTML = state.text;
        }

        this.speed = state.speed;
        this.speedControl.value = state.speed;
        this.speedDisplay.textContent = state.speed;

        this.fontSize = state.fontSize;
        this.fontSizeControl.value = state.fontSize;
        this.fontSizeDisplay.textContent = state.fontSize + 'px';

        this.segmentDuration = (state.segmentLength || 600) * 1000;
        this.segmentMinutesInput.value = state.segmentMinutes;
        this.segmentSecondsInput.value = state.segmentSeconds;

        this.mirrorModeCheckbox.checked = !!state.mirrorMode;
        this.hideTimerCheckbox.checked = !!state.hideTimer;
        this.onAirModeCheckbox.checked = !!state.onAir;

        // Mirror playback state locally (without re-sending start/pause, which would
        // reset the server's timing reference and cause a visible jump on every display).
        this.isPlaying = !!state.isPlaying;
        this.isPaused = !!state.isPaused;
        this.startTime = state.startTime;
        this.pausedTime = state.pausedTime || 0;
        this.startBtn.disabled = this.isPlaying;
        this.pauseBtn.disabled = !this.isPlaying;
        if (this.isPlaying) {
            this.startTimer();
        }

        this.updateDurationCalculations();
        this.updateCountdownDisplay();
    }

    updateConnectionInfo(data) {
        // Update connection status display with count info
        const totalConnections = data.controllers + data.displays;
        const displayText = `Connected (${data.displays} display${data.displays !== 1 ? 's' : ''})`;
        this.updateConnectionStatus('connected', displayText);
    }

    renderDisplaysRoster(displays) {
        this.knownDisplays = displays || [];

        if (!this.displaysRoster) return;

        if (this.knownDisplays.length === 0) {
            this.displaysRoster.innerHTML = '<span class="displays-roster-empty">No displays connected</span>';
            return;
        }

        const sorted = [...this.knownDisplays].sort((a, b) => a.label.localeCompare(b.label));

        this.displaysRoster.innerHTML = sorted.map(display => {
            const isConnected = display.status === 'connected';
            const meta = isConnected ? '' :
                `<span class="display-chip-meta">lost ${this.formatTimeAgo(display.lastSeen)}</span>`;

            // How far this display's own reading position sits from the server's, in
            // words. Shown live so a display that is not where it should be says so,
            // instead of leaving it to the operator to spot two screens on different
            // lines. Anything under a word is normal transport jitter.
            let drift = '';
            if (isConnected && typeof display.driftWords === 'number') {
                const off = Math.abs(display.driftWords);
                if (off >= 1) {
                    const sign = display.driftWords > 0 ? '+' : '-';
                    drift = `<span class="display-chip-drift ${off >= 5 ? 'bad' : ''}">${sign}${off.toFixed(1)} words</span>`;
                }
            }

            // A display still running code older than what this server serves. It
            // reloads itself when it notices, so this is normally visible only briefly -
            // but while it shows, that display's scrolling genuinely cannot be trusted.
            const stale = display.stale
                ? '<span class="display-chip-stale" title="This display is running outdated code and is reloading">old code</span>'
                : '';

            return `
                <div class="display-chip ${isConnected ? 'connected' : 'disconnected'}">
                    <span class="status-indicator ${isConnected ? 'connected' : 'disconnected'}">●</span>
                    <span class="display-chip-label">${this.escapeHtml(display.label)}</span>
                    ${stale}
                    ${drift}
                    ${meta}
                </div>
            `;
        }).join('');
    }

    formatTimeAgo(timestampMs) {
        const seconds = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
        if (seconds < 60) return `${seconds}s ago`;
        const minutes = Math.floor(seconds / 60);
        return `${minutes}m ago`;
    }

    escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }
    
    async handleFileUpload(event) {
        const file = event.target.files[0];
        if (!file) return;
        
        try {
            let text = '';
            
            if (file.type === 'text/plain') {
                text = await this.readTextFile(file);
            } else if (file.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || 
                       file.name.toLowerCase().endsWith('.docx')) {
                text = await this.readWordDocument(file);
            } else if (file.type.includes('word') || file.name.toLowerCase().endsWith('.doc')) {
                alert('Legacy .doc files are not supported. Please use .docx format or convert to text.');
                return;
            } else {
                text = await this.readTextFile(file);
            }
            
            this.setPrompterText(text);
        } catch (error) {
            alert('Error reading file: ' + error.message);
        }
    }
    
    readTextFile(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = (e) => resolve(e.target.result);
            reader.onerror = (e) => reject(new Error('Failed to read file'));
            reader.readAsText(file);
        });
    }
    
    readWordDocument(file) {
        return new Promise((resolve, reject) => {
            if (typeof mammoth === 'undefined') {
                reject(new Error('Mammoth library not loaded. Please refresh the page.'));
                return;
            }
            
            const reader = new FileReader();
            reader.onload = async (e) => {
                try {
                    const arrayBuffer = e.target.result;
                    const result = await mammoth.extractRawText({arrayBuffer: arrayBuffer});
                    
                    if (result.messages && result.messages.length > 0) {
                        console.warn('Word document conversion warnings:', result.messages);
                    }
                    
                    resolve(result.value);
                } catch (error) {
                    reject(new Error('Failed to parse Word document: ' + error.message));
                }
            };
            reader.onerror = (e) => reject(new Error('Failed to read Word document'));
            reader.readAsArrayBuffer(file);
        });
    }
    
    setPrompterText(text) {
        // Auto-format if enabled
        if (this.autoFormatCheckbox.checked) {
            text = this.formatTextForTeleprompterStandards(text);
        }
        
        const paragraphs = text.split('\n\n').filter(p => p.trim().length > 0);
        this.textPreview.innerHTML = paragraphs.map(p => `<p>${p.trim()}</p>`).join('');
        this.sendTextUpdate();
        this.updateDurationCalculations();
    }
    
    sendTextUpdate() {
        const content = this.textPreview.innerHTML;
        this.sendMessage({ type: 'setText', content: content });
    }
    
    clearText() {
        this.textPreview.innerHTML = '<p>Upload your manuscript or type your text here...</p>';
        this.sendTextUpdate();
        this.reset();
        this.updateDurationCalculations();
    }
    
    updateSpeed(value) {
        this.speed = parseInt(value);
        this.speedDisplay.textContent = this.speed;
        this.sendMessage({ type: 'setSpeed', value: this.speed });
        this.updateDurationCalculations();
    }
    
    updateSegmentLength() {
        const minutes = parseInt(this.segmentMinutesInput.value) || 0;
        const seconds = parseInt(this.segmentSecondsInput.value) || 0;
        
        // Convert to milliseconds
        this.segmentDuration = (minutes * 60 + seconds) * 1000;
        
        // Send total seconds to server
        this.sendMessage({ 
            type: 'setSegmentLength', 
            minutes: minutes,
            seconds: seconds,
            totalSeconds: minutes * 60 + seconds
        });
        
        this.updateDurationCalculations();
        this.updateCountdownDisplay();
    }
    
    updateFontSize(value) {
        this.fontSize = parseInt(value);
        this.fontSizeDisplay.textContent = this.fontSize + 'px';
        this.sendMessage({ type: 'setFontSize', value: this.fontSize });
        this.refreshDisplays();
    }

    // Tells every display to re-measure its own layout. Debounced because the font-size
    // slider fires on every pixel of drag, and a display only needs the final size.
    // Each display already re-measures on its own when the font size or its window
    // changes; this is the controller-side guarantee that they all end up re-measured
    // even when a device misses or coalesces its own layout events (iOS Safari does).
    refreshDisplays() {
        clearTimeout(this.refreshDisplaysTimeout);
        this.refreshDisplaysTimeout = setTimeout(() => {
            this.sendMessage({ type: 'refreshDisplays', mode: 'soft' });
        }, 250);
    }

    // Full page reload on every display - the escape hatch when a display is visibly
    // stuck rather than just mis-measured. Displays come back on the correct word
    // (the server's authoritative position is restored on reconnect), but the screen
    // does go blank for a moment, so this is deliberately a manual button.
    reloadDisplays() {
        clearTimeout(this.refreshDisplaysTimeout);
        this.sendMessage({ type: 'refreshDisplays', mode: 'hard' });
    }
    
    updateMirrorMode(enabled) {
        this.sendMessage({ type: 'setMirrorMode', enabled: enabled });
    }
    
    updateHideTimer(enabled) {
        this.sendMessage({ type: 'setHideTimer', enabled: enabled });
    }
    
    updateOnAir(enabled) {
        this.sendMessage({ type: 'setOnAir', enabled: enabled });
    }
    
    updateScheduledStart() {
        const scheduledTime = this.scheduledStartInput.value;
        if (scheduledTime) {
            const scheduledDate = new Date(scheduledTime);
            const now = new Date();
            
            if (scheduledDate <= now) {
                alert('Scheduled time must be in the future');
                this.scheduledStartInput.value = '';
                return;
            }
            
            this.scheduleInfo.innerHTML = `<span>Scheduled for: ${scheduledDate.toLocaleString()}</span>`;
            this.sendMessage({ 
                type: 'setScheduledStart', 
                scheduledTime: scheduledDate.getTime() 
            });
        } else {
            this.clearScheduledStart();
        }
    }
    
    clearScheduledStart() {
        this.scheduledStartInput.value = '';
        this.scheduleInfo.innerHTML = '<span>No scheduled start time set</span>';
        this.sendMessage({ type: 'clearScheduledStart' });
    }
    
    start() {
        if (this.isPaused) {
            this.resume();
            return;
        }
        
        this.isPlaying = true;
        this.isPaused = false;
        this.startTime = Date.now() - (this.pausedTime || 0);
        
        // Auto-enable on air indicator
        this.onAirModeCheckbox.checked = true;
        
        this.startBtn.disabled = true;
        this.pauseBtn.disabled = false;
        
        this.sendMessage({ type: 'start' });
        this.startTimer();
    }
    
    pause() {
        this.isPaused = true;
        this.isPlaying = false;
        this.pausedTime = Date.now() - this.startTime;
        
        this.startBtn.disabled = false;
        this.pauseBtn.disabled = true;
        
        this.sendMessage({ type: 'pause' });
        this.stopTimer();
    }
    
    resume() {
        this.isPlaying = true;
        this.isPaused = false;
        this.startTime = Date.now() - this.pausedTime;
        
        this.startBtn.disabled = true;
        this.pauseBtn.disabled = false;
        
        this.sendMessage({ type: 'start' });
        this.startTimer();
    }
    
    reset() {
        this.isPlaying = false;
        this.isPaused = false;
        this.currentPosition = 0;
        this.startTime = null;
        this.pausedTime = 0;
        
        this.startBtn.disabled = false;
        this.pauseBtn.disabled = true;
        
        this.sendMessage({ type: 'reset' });
        this.stopTimer();
        this.updateDisplay();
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
        const elapsed = this.startTime ? Date.now() - this.startTime : this.pausedTime;
        const remaining = Math.max(0, this.segmentDuration - elapsed);
        
        this.updateCountdownDisplay(remaining);
        this.updateElapsedDisplay(elapsed);
        
        // Auto-pause when segment time is reached
        if (remaining <= 0 && this.isPlaying) {
            this.pause();
            alert('Segment time completed!');
        }
    }
    
    updateCountdownDisplay(remaining = this.segmentDuration) {
        const minutes = Math.floor(remaining / 60000);
        const seconds = Math.floor((remaining % 60000) / 1000);
        
        this.segmentTimer.textContent = `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
    }
    
    updateElapsedDisplay(elapsed) {
        const minutes = Math.floor(elapsed / 60000);
        const seconds = Math.floor((elapsed % 60000) / 1000);
        
        this.elapsedTimer.textContent = `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
    }
    
    updateDurationCalculations() {
        const wordCount = this.getWordCount();
        const segmentDurationMs = this.segmentDuration;

        this.wordCount.textContent = wordCount.toLocaleString();

        // Speed 0 (stopped) or negative (rewind) has no meaningful "time to read" estimate
        if (this.speed <= 0) {
            this.expectedDuration.textContent = '—';
            this.diffValue.textContent = '—';
            this.durationDiff.classList.remove('positive', 'negative', 'neutral');
            this.durationDiff.classList.add('neutral');
            return;
        }

        const expectedDurationMs = this.calculateExpectedDuration(wordCount);
        this.expectedDuration.textContent = this.formatDuration(expectedDurationMs);

        // Calculate and display difference
        const differenceMs = segmentDurationMs - expectedDurationMs;
        this.diffValue.textContent = this.formatDurationDiff(differenceMs);

        // Update styling based on difference
        this.durationDiff.classList.remove('positive', 'negative', 'neutral');
        if (Math.abs(differenceMs) < 30000) {
            this.durationDiff.classList.add('neutral');
        } else if (differenceMs > 0) {
            this.durationDiff.classList.add('positive');
        } else {
            this.durationDiff.classList.add('negative');
        }
    }

    getWordCount() {
        const text = this.textPreview.textContent || this.textPreview.innerText || '';
        const words = text.trim().split(/\s+/).filter(word => word.length > 0);
        return words.length;
    }

    calculateExpectedDuration(wordCount) {
        return Math.round((wordCount / this.speed) * 60 * 1000);
    }
    
    formatDuration(milliseconds) {
        const totalSeconds = Math.floor(milliseconds / 1000);
        const minutes = Math.floor(totalSeconds / 60);
        const seconds = totalSeconds % 60;
        return `${minutes}:${seconds.toString().padStart(2, '0')}`;
    }
    
    formatDurationDiff(milliseconds) {
        const isNegative = milliseconds < 0;
        const absMs = Math.abs(milliseconds);
        const totalSeconds = Math.floor(absMs / 1000);
        const minutes = Math.floor(totalSeconds / 60);
        const seconds = totalSeconds % 60;
        const sign = isNegative ? '-' : '+';
        return `${sign}${minutes}:${seconds.toString().padStart(2, '0')}`;
    }
    
    updateConnectionStatus(status, text) {
        this.statusIndicator.className = `status-indicator ${status}`;
        this.statusText.textContent = text;
    }
    
    updateDisplayUrl() {
        const protocol = window.location.protocol;
        const hostname = this.getDisplayHostname();
        const port = window.location.port ? `:${window.location.port}` : '';
        const displayUrl = `${protocol}//${hostname}${port}/display.html`;
        this.displayUrl.textContent = displayUrl;
        this.renderDisplayQrCode(displayUrl);
    }

    renderDisplayQrCode(displayUrl) {
        if (!this.qrcodeContainer || typeof QRCode === 'undefined') return;
        this.qrcodeContainer.innerHTML = '';
        new QRCode(this.qrcodeContainer, {
            text: displayUrl,
            width: 180,
            height: 180,
            colorDark: '#000000',
            colorLight: '#ffffff'
        });
    }
    
    copyDisplayUrl() {
        const protocol = window.location.protocol;
        const hostname = this.getDisplayHostname();
        const port = window.location.port ? `:${window.location.port}` : '';
        const displayUrl = `${protocol}//${hostname}${port}/display.html`;

        navigator.clipboard.writeText(displayUrl).then(() => {
            this.copyUrlBtn.textContent = 'Copied!';
            setTimeout(() => {
                this.copyUrlBtn.textContent = 'Copy';
            }, 2000);
        }).catch(() => {
            // Fallback for browsers that don't support clipboard API
            const textArea = document.createElement('textarea');
            textArea.value = displayUrl;
            document.body.appendChild(textArea);
            textArea.select();
            document.execCommand('copy');
            document.body.removeChild(textArea);
            
            this.copyUrlBtn.textContent = 'Copied!';
            setTimeout(() => {
                this.copyUrlBtn.textContent = 'Copy';
            }, 2000);
        });
    }
    
    formatTextForTeleprompter() {
        const currentText = this.textPreview.textContent || this.textPreview.innerText || '';
        if (!currentText.trim()) {
            alert('No text to format. Please upload a manuscript or enter text first.');
            return;
        }
        
        const formattedText = this.formatTextForTeleprompterStandards(currentText);
        this.setPrompterTextDirectly(formattedText);
    }
    
    setPrompterTextDirectly(text) {
        const paragraphs = text.split('\n\n').filter(p => p.trim().length > 0);
        this.textPreview.innerHTML = paragraphs.map(p => `<p>${p.trim()}</p>`).join('');
        this.sendTextUpdate();
        this.updateDurationCalculations();
    }
    
    formatTextForTeleprompterStandards(text) {
        let formattedText = text;
        
        // Apply selected formatting options
        if (this.formatCapsCheckbox.checked) {
            formattedText = this.convertToUppercase(formattedText);
        }
        
        if (this.formatNumbersCheckbox.checked) {
            formattedText = this.convertNumbersToWords(formattedText);
        }
        
        if (this.formatPunctuationCheckbox.checked) {
            formattedText = this.enhancePunctuationPauses(formattedText);
        }
        
        if (this.formatSentencesCheckbox.checked) {
            formattedText = this.formatSentenceBreaks(formattedText);
        }
        
        if (this.formatParagraphsCheckbox.checked) {
            formattedText = this.addParagraphBreaks(formattedText);
        }
        
        return formattedText;
    }
    
    convertToUppercase(text) {
        return text.toUpperCase();
    }
    
    convertNumbersToWords(text) {
        const numberWords = {
            '0': 'ZERO', '1': 'ONE', '2': 'TWO', '3': 'THREE', '4': 'FOUR',
            '5': 'FIVE', '6': 'SIX', '7': 'SEVEN', '8': 'EIGHT', '9': 'NINE',
            '10': 'TEN', '11': 'ELEVEN', '12': 'TWELVE', '13': 'THIRTEEN',
            '14': 'FOURTEEN', '15': 'FIFTEEN', '16': 'SIXTEEN', '17': 'SEVENTEEN',
            '18': 'EIGHTEEN', '19': 'NINETEEN', '20': 'TWENTY', '30': 'THIRTY',
            '40': 'FORTY', '50': 'FIFTY', '60': 'SIXTY', '70': 'SEVENTY',
            '80': 'EIGHTY', '90': 'NINETY', '100': 'ONE HUNDRED'
        };
        
        // Convert simple numbers (0-100) to words
        return text.replace(/\b(\d{1,3})\b/g, (match, number) => {
            const num = parseInt(number);
            if (numberWords[num]) {
                return numberWords[num];
            } else if (num < 100) {
                const tens = Math.floor(num / 10) * 10;
                const ones = num % 10;
                if (tens > 0 && ones > 0) {
                    return `${numberWords[tens]}-${numberWords[ones]}`;
                }
            }
            return match; // Return original if not found
        });
    }
    
    enhancePunctuationPauses(text) {
        // Add extra spaces for natural pauses
        return text
            .replace(/\./g, '. ')  // Period pause
            .replace(/,/g, ', ')   // Comma pause
            .replace(/;/g, '; ')   // Semicolon pause
            .replace(/:/g, ': ')   // Colon pause
            .replace(/\?/g, '? ')  // Question pause
            .replace(/!/g, '! ')   // Exclamation pause
            .replace(/\s+/g, ' ')  // Clean up multiple spaces
            .trim();
    }
    
    formatSentenceBreaks(text) {
        // Put each sentence on its own line
        return text
            .replace(/([.!?])\s+/g, '$1\n\n')  // Line break after sentence-ending punctuation
            .replace(/\n\n+/g, '\n\n')         // Clean up multiple line breaks
            .trim();
    }
    
    addParagraphBreaks(text) {
        // Ensure proper paragraph spacing for teleprompter readability
        const sentences = text.split(/\n\n/);
        const groupedSentences = [];
        
        // Group sentences into logical paragraphs (3-4 sentences max)
        for (let i = 0; i < sentences.length; i += 3) {
            const paragraph = sentences.slice(i, i + 3).join('\n\n');
            groupedSentences.push(paragraph);
        }
        
        return groupedSentences.join('\n\n\n'); // Extra space between paragraphs
    }
}

// Initialize controller when page loads
document.addEventListener('DOMContentLoaded', () => {
    new TeleprompterController();
});