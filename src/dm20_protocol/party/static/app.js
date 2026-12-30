/**
 * Party Mode Player UI — WebSocket Client & DOM Controller
 *
 * D&D Beyond-style tabbed interface with WebSocket connection,
 * auto-reconnect, message routing, action submission, and
 * character data rendering across 4 tabs.
 *
 * No external dependencies. Vanilla JavaScript only.
 */

(function () {
    'use strict';

    // ===== Configuration =====
    var config = window.PARTY_CONFIG || {};
    var TOKEN = config.token || '';
    var PLAYER_ID = config.playerId || '';
    var PLAYER_NAME = config.playerName || PLAYER_ID;
    var VAPID_PUBLIC_KEY = config.vapidPublicKey || '';
    var WS_PROTOCOL = (window.location.protocol === 'https:') ? 'wss:' : 'ws:';
    var WS_URL = WS_PROTOCOL + '//' + window.location.host + '/ws?token=' + TOKEN;
    const API_BASE = window.location.origin;

    // Reconnect settings
    const RECONNECT_BASE_MS = 1000;
    const RECONNECT_MAX_MS = 30000;
    const HEARTBEAT_INTERVAL_MS = 30000;

    // ===== State =====
    let ws = null;
    let reconnectAttempt = 0;
    let reconnectTimer = null;
    let heartbeatTimer = null;
    let lastSeenTimestamp = null;
    let historyRequested = false;
    var renderedMsgIds = {};
    let isConnected = false;
    let pendingActionId = null;
    let systemMessageCount = 0;
    let lastSystemText = null;
    let connectedAnnounced = false;
    // fix 17: feed pagination state
    var FEED_VISIBLE_COUNT = 30;
    var feedMessageEls = [];
    var feedShowAll = false;
    var feedToggleEl = null;
    let isPrivateMode = false;
    let activeTab = 'game';
    let cachedCharacterData = null;

    // Audio playback state
    let audioContext = null;
    let audioChunkBuffers = {};  // keyed by stream id (sequence tracking)
    let audioPlaybackQueue = [];
    let isPlayingAudio = false;
    let audioMuted = localStorage.getItem('audioMuted') === 'true';

    // ===== DOM References =====
    const $ = (sel) => document.querySelector(sel);
    const $$ = (sel) => document.querySelectorAll(sel);

    const dom = {
        connectionDot: $('.connection-dot'),
        narrativeFeed: $('.narrative-feed'),
        systemMessages: $('.system-section__messages'),
        systemCount: $('.system-section__count'),
        actionInput: $('.action-bar__input'),
        actionSend: $('.action-bar__send'),
        actionStatus: $('.action-bar__status'),
        actionForm: $('.action-bar__form'),
        privateBtn: $('.action-bar__private-toggle'),
        headerName: $('.header__name'),
        headerSubtitle: $('.header__subtitle'),
        hpFill: $('.hp-bar__fill'),
        hpText: $('.hp-bar__text'),
        acValue: $('#stat-ac'),
        levelValue: $('#stat-level'),
        speedValue: $('#stat-speed'),
        initValue: $('#stat-init'),
        initBadge: $('#stat-init-badge'),
        muteBtn: $('#mute-btn'),
        conditions: $('.header__conditions'),
        combatBanner: $('.combat-banner'),
        combatInfo: $('.combat-banner__info'),
        initiativeList: $('.initiative-list'),
        abilityGrid: $('.ability-grid'),
        savingThrowsList: $('.saving-throws-list'),
        skillsList: $('.skills-list'),
        featuresList: $('.features-list'),
        proficienciesSummary: $('.proficiencies-summary'),
        spellcastingHeader: $('.spellcasting-header'),
        spellSlots: $('.spell-slots'),
        spellsKnownList: $('.spells-known-list'),
        equipmentSlots: $('.equipment-slots'),
        inventoryList: $('.inventory-list'),
        currencyDisplay: $('.currency-display'),
        currencySection: $('#currency-section'),
    };


    // ===== Tab Switching =====

    function switchTab(tabName) {
        if (tabName === activeTab) return;
        activeTab = tabName;
        var pressed = document.querySelector('.tab-bar__btn[data-tab="' + tabName + '"]');
        if (pressed) pressed.classList.remove('has-news');
        if (tabName === 'game') setTimeout(markSeen, 50);

        // Update content visibility
        $$('.tab-content').forEach(function (el) {
            el.classList.toggle('tab-content--active', el.dataset.tab === tabName);
        });

        // Update tab bar buttons
        $$('.tab-bar__btn').forEach(function (btn) {
            btn.classList.toggle('tab-bar__btn--active', btn.dataset.tab === tabName);
        });
    }


    // ===== WebSocket Connection =====

    function connect() {
        if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) {
            return;
        }

        updateConnectionStatus('reconnecting');
        ws = new WebSocket(WS_URL);

        ws.onopen = function () {
            isConnected = true;
            reconnectAttempt = 0;
            updateConnectionStatus('connected');
            startHeartbeat();

            // fix 11: request history on EVERY (re)connect, not once per page.
            // First load: lastSeenTimestamp is null -> since:'' -> the server
            // returns the full backlog. Reconnect: since = the last narrative
            // actually rendered -> the server returns only what was missed while
            // the socket was down. renderedMsgIds dedups any boundary overlap.
            // (The old once-per-page gate meant a phone that slept through a DM
            // post and then auto-reconnected never received it.)
            historyRequested = true;
            ws.send(JSON.stringify({
                type: 'history_request',
                since: lastSeenTimestamp || '',
            }));
        };

        ws.onmessage = function (event) {
            try {
                var msg = JSON.parse(event.data);
                handleMessage(msg);
            } catch (e) {
                console.error('Failed to parse WebSocket message:', e);
            }
        };

        ws.onclose = function () {
            isConnected = false;
            stopHeartbeat();
            updateConnectionStatus('disconnected');
            scheduleReconnect();
        };

        ws.onerror = function (err) {
            console.error('WebSocket error:', err);
        };
    }

    function scheduleReconnect() {
        if (reconnectTimer) clearTimeout(reconnectTimer);
        var delay = Math.min(RECONNECT_BASE_MS * Math.pow(2, reconnectAttempt), RECONNECT_MAX_MS);
        reconnectAttempt++;
        updateConnectionStatus('reconnecting');
        reconnectTimer = setTimeout(connect, delay);
    }

    function startHeartbeat() {
        stopHeartbeat();
        heartbeatTimer = setInterval(function () {
            if (ws && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'heartbeat' }));
            }
        }, HEARTBEAT_INTERVAL_MS);
    }

    function stopHeartbeat() {
        if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
        }
    }

    function updateConnectionStatus(status) {
        if (!dom.connectionDot) return;
        dom.connectionDot.className = 'connection-dot';
        if (status === 'connected') {
            dom.connectionDot.classList.add('connection-dot--connected');
        } else if (status === 'reconnecting') {
            dom.connectionDot.classList.add('connection-dot--reconnecting');
        }
    }


    // ===== Message Handler =====

    function handleMessage(msg) {
        // fix 11: only advance lastSeenTimestamp on real feed content, and only
        // ever forward. system/connected messages carry a local-time clock that
        // sorts BEFORE the server's UTC '...Z' response timestamps, so tracking
        // them would rewind the cursor and make the reconnect history_request
        // replay a chunk of feed the player already has.
        if (msg.timestamp && (msg.type === 'narrative' || msg.type === 'private')) {
            if (!lastSeenTimestamp || msg.timestamp > lastSeenTimestamp) {
                lastSeenTimestamp = msg.timestamp;
            }
        }

        switch (msg.type) {
            case 'connected':
                setDmPresence(msg.dm_last_active);
                // fix 12: the socket reconnects constantly on mobile; only
                // announce the connection once per page load.
                if (!connectedAnnounced) {
                    connectedAnnounced = true;
                    addSystemMessage('Connected as ' + PLAYER_NAME);
                }
                fetchCharacter();
                if (window.DM20Table) window.DM20Table.refresh(50);
                settle();
                break;

            case 'narrative':
                var isNewNarr = !!(msg.id && !renderedMsgIds[msg.id]);
                addNarrativeMessage(msg);
                if (isNewNarr) notifyNew(msg, msg.content || msg.narrative, false);
                break;

            case 'dm_presence':
                setDmPresence(msg.last_active);
                break;

            case 'thinking':
                showThinkingIndicator(msg.message);
                break;

            case 'private':
                // fix 15: server collapses narrative+private resolves into a
                // single 'private' frame and never sends the narrative
                // separately — render it here too (dedups on id, skips blank).
                // fix 19: a private-only resolve must clear the thinking bubble too.
                hideThinkingIndicator();
                if (((msg.narrative || '') + '').trim()) {
                    addNarrativeMessage(msg);
                }
                addPrivateMessage(msg);
                notifyNew(msg, msg.content || msg.private || msg.narrative, true);
                break;

            case 'character_update':
                updateCharacterBar(msg.data);
                updateCharacterTabs(msg.data);
                break;

            case 'character_changed':
                // live sheet update: server pinged; re-fetch through the checked route
                scheduleCharacterRefresh(400);
                if (window.DM20Table) window.DM20Table.refresh(400);
                break;

            case 'table_changed':
                if (window.DM20Table) window.DM20Table.refresh(150);
                break;

            case 'combat_state':
                updateCombatState(msg.data);
                break;

            case 'action_status':
                updateActionStatus(msg.action_id, msg.status, msg.error);
                break;

            case 'system':
                addSystemMessage(msg.content);
                break;

            case 'audio':
                handleAudioChunk(msg);
                break;

            case 'ping':
                if (ws && ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({ type: 'pong' }));
                }
                break;

            default:
                console.log('Unknown message type:', msg.type, msg);
        }
    }


    // ===== Message Rendering =====

    function formatTime(timestamp) {
        if (!timestamp) return '';
        try {
            var d = new Date(timestamp);
            return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        } catch (e) {
            return '';
        }
    }

    function createMessageEl(cssClass, sender, content, timestamp) {
        var el = document.createElement('div');
        el.className = 'message ' + cssClass;
        el.innerHTML =
            '<div class="message__header">' +
            '<span class="message__sender">' + escapeHtml(sender) + '</span>' +
            '<span class="message__timestamp">' + formatTime(timestamp) + '</span>' +
            '</div>' +
            '<div class="message__content">' + escapeHtml(content) + '</div>';
        return el;
    }

    // True if the feed is scrolled at (or near) the bottom. Used so incoming
    // messages only auto-scroll when the player hasn't deliberately scrolled up
    // to read something — otherwise other players' activity yanks them down.
    function isFeedNearBottom() {
        var f = dom.narrativeFeed;
        if (!f) return true;
        return f.scrollHeight - f.scrollTop - f.clientHeight < 120;
    }

    // Messages arrive from two places (the DM's replies over the socket, the player's own
    // posts from /table), so each is placed by its time rather than by arrival.
    function appendToFeed(el, timestamp) {
        var feed = dom.narrativeFeed;
        if (!feed) return;
        var empty = document.getElementById('empty-state');
        if (empty) empty.remove();
        var stick = isFeedNearBottom();
        var at = timestamp ? Date.parse(timestamp) : NaN;
        el.dataset.at = isNaN(at) ? Infinity : at;
        var before = null;
        if (!isNaN(at)) {
            for (var n = feed.lastElementChild; n && n.dataset.at !== undefined && Number(n.dataset.at) > at; n = n.previousElementSibling) before = n;
        }
        feed.insertBefore(el, before);
        placeUnreadLine();
        if (settling) settle();
        else if (stick) feed.scrollTop = feed.scrollHeight;
        else if (!el.classList.contains('message--action') && !el.classList.contains('message--other')) showJump(el);
    }

    // ----- where the player left off -----
    var SEEN_KEY = 'dm20-seen-' + PLAYER_ID;
    var seenAt = Number(localStorage.getItem(SEEN_KEY) || 0);   // when this visit began
    var settling = true, settleTimer = null, unreadLine = null, jumpTo = null;

    function placeUnreadLine() {
        if (!seenAt || !settling) return;
        if (unreadLine) unreadLine.remove();
        unreadLine = null;
        var all = dom.narrativeFeed.querySelectorAll('.message--narrative, .message--private');
        for (var i = 0; i < all.length; i++) {
            if (Number(all[i].dataset.at) > seenAt) {
                if (i === 0) return;               // everything is new: no line needed
                unreadLine = document.createElement('div');
                unreadLine.className = 'new-line';
                unreadLine.textContent = 'New since you were here';
                unreadLine.dataset.at = Number(all[i].dataset.at) - 1;
                all[i].before(unreadLine);
                return;
            }
        }
    }

    // The backlog lands as a burst of messages. Once it stops, start reading at the first
    // unread one (or the bottom when there is none).
    function settle() {
        clearTimeout(settleTimer);
        settleTimer = setTimeout(function () {
            var feed = dom.narrativeFeed;
            settling = false;
            if (unreadLine) feed.scrollTop = Math.max(0, unreadLine.offsetTop - feed.offsetTop - 10);
            else {
                var last = feedMessageEls[feedMessageEls.length - 1];
                feed.scrollTop = last && last.offsetHeight > feed.clientHeight ? last.offsetTop - feed.offsetTop - 10 : feed.scrollHeight;
            }
            markSeen();
        }, 350);
    }

    function markSeen() {
        if (settling || !isLooking() || activeTab !== 'game') return;
        if (isFeedNearBottom()) {
            var last = 0;
            feedMessageEls.forEach(function (m) { if (isFinite(m.dataset.at)) last = Math.max(last, Number(m.dataset.at)); });
            if (last) localStorage.setItem(SEEN_KEY, String(last));
            hideJump();
        }
    }

    function showJump(el) {
        var btn = document.getElementById('jump');
        if (!btn) return;
        if (!jumpTo) jumpTo = el;
        var isPrivate = el.classList.contains('message--private');
        btn.textContent = isPrivate ? 'A private note for you' : 'New from the DM';
        btn.classList.toggle('jump--private', isPrivate);
        if (isPrivate) jumpTo = el;
        btn.hidden = false;
    }

    function hideJump() {
        var btn = document.getElementById('jump');
        if (btn) btn.hidden = true;
        jumpTo = null;
    }

    // Shown right after sending, and again after a reload, so a player can see what they said.
    var ownPosts = {};
    function addOwnPost(id, text, timestamp, isPrivate) {
        if (id && ownPosts[id]) return;
        if (id) ownPosts[id] = true;
        var el = createMessageEl(isPrivate ? 'message--action message--action-private' : 'message--action',
            isPrivate ? 'You, to the DM only' : 'You', text, timestamp);
        appendToFeed(el, timestamp);
        registerFeedMessage(el);
    }

    // What the others said, when the campaign lets players read each other's posts.
    function addTheirPost(p) {
        if (ownPosts[p.id]) return;
        ownPosts[p.id] = true;
        var el = createMessageEl('message--other', p.from, p.text, p.timestamp);
        appendToFeed(el, p.timestamp);
        registerFeedMessage(el);
    }

    var postsShown = false;
    window.DM20App = {
        onTable: function (data) {
            (data.theirs || []).forEach(addTheirPost);
            postsShown = data.show_posts === true;
            (data.mine || []).forEach(function (a) { addOwnPost(a.id, a.text, a.timestamp, a.private); });
            dmWatching = data.dm_watching === true;
            setDmPresence(data.dm_last_active);
        },
    };

    // fix 16: render narrative text instantly. The old word-by-word
    // typewriter effect made every reload jarring — a full backlog replay
    // started 30+ simultaneous typing animations. Text just appears now.
    // Text is filled in before the element joins the feed, so scrolling can take its full height
    // into account: a reply taller than the screen is shown from its first line, not its last.
    function showFromTop(el) {
        var feed = dom.narrativeFeed;
        if (feed && !settling && el.offsetHeight > feed.clientHeight - 40) feed.scrollTop = el.offsetTop - feed.offsetTop - 10;
    }

    // Thinking indicator: shown while DM is processing, hidden when narrative arrives
    var thinkingEl = null;

    function showThinkingIndicator(message) {
        hideThinkingIndicator();
        thinkingEl = document.createElement('div');
        thinkingEl.className = 'message message--thinking';
        thinkingEl.innerHTML =
            '<div class="message__header">' +
            '<span class="message__sender">Narrator</span>' +
            '</div>' +
            '<div class="message__content message__content--thinking">' +
            '<span class="thinking-dots"></span>' +
            escapeHtml(message || 'The Dungeon Master is consulting the dice\u2026') +
            '</div>';
        appendToFeed(thinkingEl);
    }

    function hideThinkingIndicator() {
        if (thinkingEl && thinkingEl.parentNode) {
            thinkingEl.parentNode.removeChild(thinkingEl);
        }
        thinkingEl = null;
    }

    // fix 17: feed pagination helpers.
    function ensureFeedToggle() {
        if (feedToggleEl || !dom.narrativeFeed) return;
        feedToggleEl = document.createElement('button');
        feedToggleEl.type = 'button';
        feedToggleEl.className = 'feed-toggle';
        feedToggleEl.addEventListener('click', function () {
            feedShowAll = !feedShowAll;
            updateFeedVisibility();
        });
        dom.narrativeFeed.insertBefore(feedToggleEl, dom.narrativeFeed.firstChild);
    }

    function updateFeedVisibility() {
        if (!dom.narrativeFeed) return;
        var total = feedMessageEls.length;
        var hiddenCount = feedShowAll ? 0 : Math.max(0, total - FEED_VISIBLE_COUNT);
        var stick = isFeedNearBottom();
        for (var i = 0; i < total; i++) {
            feedMessageEls[i].hidden = i < hiddenCount;
        }
        if (hiddenCount > 0) {
            ensureFeedToggle();
            feedToggleEl.hidden = false;
            feedToggleEl.textContent = 'Show ' + hiddenCount + ' earlier message' + (hiddenCount === 1 ? '' : 's');
        } else if (feedToggleEl) {
            if (feedShowAll && total > FEED_VISIBLE_COUNT) {
                feedToggleEl.hidden = false;
                feedToggleEl.textContent = 'Show recent only';
            } else {
                feedToggleEl.hidden = true;
            }
        }
        if (stick && dom.narrativeFeed) {
            dom.narrativeFeed.scrollTop = dom.narrativeFeed.scrollHeight;
        }
    }

    function registerFeedMessage(el) {
        feedMessageEls.push(el);
        updateFeedVisibility();
    }

    function addNarrativeMessage(msg) {
        // fix 13: a resolve whose only purpose was a private_messages reply
        // comes through with a blank narrative — don't render an empty bubble.
        // fix 19: but still clear the thinking bubble (it was left stuck).
        hideThinkingIndicator();
        if (!((msg.content || msg.narrative || '').trim())) return;
        if (msg.id) {
            if (renderedMsgIds[msg.id]) return;
            renderedMsgIds[msg.id] = true;
        }
        hideThinkingIndicator();  // remove "DM is thinking" bubble if present
        var text = msg.content || msg.narrative || '';
        var el = document.createElement('div');
        el.className = 'message message--narrative';

        var headerEl = document.createElement('div');
        headerEl.className = 'message__header';
        headerEl.innerHTML =
            '<span class="message__timestamp">' + formatTime(msg.timestamp) + '</span>';

        var contentEl = document.createElement('div');
        contentEl.className = 'message__content';

        el.appendChild(headerEl);
        el.appendChild(contentEl);
        contentEl.innerHTML = renderMarkdown(text);
        var follow = isFeedNearBottom();
        appendToFeed(el, msg.timestamp);
        registerFeedMessage(el);  // fix 17: feed pagination

        if (follow) showFromTop(el);
    }

    // A private note sits in the story where it happened. If the player is reading further up,
    // the button that appears takes them to it, so others' activity can't push it out of sight.
    var privateShown = {};
    function addPrivateMessage(msg) {
        var text = msg.content || msg.private || '';
        if (!text.trim() || (msg.id && privateShown[msg.id])) return;
        if (msg.id) privateShown[msg.id] = true;
        var el = document.createElement('div');
        el.className = 'message message--private';
        el.innerHTML =
            '<div class="message__header">' +
            '<span class="message__sender">Only you see this</span>' +
            '<span class="message__timestamp">' + formatTime(msg.timestamp) + '</span>' +
            '</div>' +
            '<div class="message__content">' + renderMarkdown(text) + '</div>';
        appendToFeed(el, msg.timestamp);
        registerFeedMessage(el);
    }

    function addSystemMessage(content) {
        // fix 12: route to the Session-log panel, not the narrative feed;
        // collapse consecutive duplicates (mobile reconnect churn).
        if (content === lastSystemText) return;
        lastSystemText = content;
        var host = dom.systemMessages || dom.narrativeFeed;
        if (!host) return;
        var el = document.createElement('div');
        el.className = 'message message--system';
        el.innerHTML = '<div class="message__content">' + escapeHtml(content) + '</div>';
        host.appendChild(el);
        systemMessageCount++;
        if (dom.systemCount) dom.systemCount.textContent = systemMessageCount;
    }

    function addCombatMessage(content, timestamp) {
        var el = createMessageEl('message--combat', 'Combat', content, timestamp);
        appendToFeed(el);
    }

    function escapeHtml(text) {
        if (!text) return '';
        var div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }

    // Small markdown renderer. The text is HTML-escaped first; markup is added only after that.
    function inlineMarkdown(s) {
        return s
            .replace(/`([^`\n]+)`/g, '<code>$1</code>')
            .replace(/\*\*([^\n]+?)\*\*/g, '<strong>$1</strong>')
            .replace(/\*([^\s*][^\n*]*?)\*/g, '<em>$1</em>')
            .replace(/(^|[\s(\u201c"])_([^\n_]+)_(?=$|[\s).,!?;:\u201d"])/g, '$1<em>$2</em>');
    }

    function renderMarkdown(text) {
        if (!text) return '';
        var html = '', para = [], items = [], quote = [];
        function flush() {
            if (para.length) html += '<p>' + inlineMarkdown(para.join('\n')).replace(/\n/g, '<br>') + '</p>';
            if (items.length) html += '<ul>' + items.map(function (i) { return '<li>' + inlineMarkdown(i) + '</li>'; }).join('') + '</ul>';
            if (quote.length) html += '<blockquote>' + inlineMarkdown(quote.join('\n')).replace(/\n/g, '<br>') + '</blockquote>';
            para = []; items = []; quote = [];
        }
        escapeHtml(text).split('\n').forEach(function (line) {
            var m;
            if (!line.trim()) flush();
            else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); html += '<hr>'; }
            else if ((m = line.match(/^\s*#{1,6}\s+(.*)$/))) { flush(); html += '<h4>' + inlineMarkdown(m[1]) + '</h4>'; }
            else if ((m = line.match(/^\s*(?:[-*\u2022]|\d+[.)])\s+(.*)$/))) { if (para.length || quote.length) flush(); items.push(m[1]); }
            else if ((m = line.match(/^\s*&gt;\s?(.*)$/))) { if (para.length || items.length) flush(); quote.push(m[1]); }
            else { if (items.length || quote.length) flush(); para.push(line); }
        });
        flush();
        return html;
    }


    // ===== Action Submission =====

    function submitAction() {
        var input = dom.actionInput;
        if (!input) return;

        var text = input.value.trim();
        if (!text) return;

        input.disabled = true;
        if (dom.actionSend) dom.actionSend.disabled = true;
        setActionStatus('Sending...', 'queued');

        var sendingPrivate = isPrivateMode;

        fetch(API_BASE + '/action', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + TOKEN,
            },
            body: JSON.stringify({ action: text, private: sendingPrivate }),
        })
            .then(function (resp) { return resp.json(); })
            .then(function (data) {
                if (data.success) {
                    pendingActionId = data.action_id;
                    input.value = '';
                    setActionStatus(sendingPrivate ? 'Sent to the DM only' : postsShown ? 'Sent. Players whose characters are with you can read it.' : 'Sent', 'queued');

                    // Whisper mode now stays toggled until the player explicitly untoggles it
                    // (previously reset to public after every send)

                    // Clear "sent" status after 3s if not yet processing
                    setTimeout(function () {
                        if (pendingActionId === data.action_id) {
                            setActionStatus('', '');
                        }
                    }, 3000);

                    fitInput();
                    addOwnPost(data.action_id, text, new Date().toISOString(), sendingPrivate);
                    dom.narrativeFeed.scrollTop = dom.narrativeFeed.scrollHeight;
                } else {
                    setActionStatus('Not sent: ' + (data.error || 'unknown error') + '. Your text is still here.', 'error');
                }
            })
            .catch(function (err) {
                setActionStatus('Not sent: no connection. Your text is still here, try again.', 'error');
                console.error('Action submission error:', err);
            })
            .finally(function () {
                input.disabled = false;
                if (dom.actionSend) dom.actionSend.disabled = false;
                input.focus();
            });
    }

    function fitInput() {
        var i = dom.actionInput;
        if (!i) return;
        i.style.height = 'auto';
        i.style.height = (i.scrollHeight + 2) + 'px';
    }

    function updateActionStatus(actionId, status, errorMsg) {
        if (status === 'rejected') {
            setActionStatus(errorMsg || 'Action rejected', 'error');
            setTimeout(function () { setActionStatus('', ''); }, 3000);
            return;
        }

        if (actionId === pendingActionId) {
            if (status === 'processing') {
                setActionStatus('Processing...', 'processing');
            } else if (status === 'resolved') {
                setActionStatus('Done', 'resolved');
                pendingActionId = null;
                setTimeout(function () { setActionStatus('', ''); }, 2000);
            }
        }
    }

    function setActionStatus(text, cssStatus) {
        if (!dom.actionStatus) return;
        dom.actionStatus.textContent = text;
        dom.actionStatus.className = 'action-bar__status';
        if (cssStatus) {
            dom.actionStatus.classList.add('action-bar__status--' + cssStatus);
        }
    }


    // ===== Character Data =====

    function fetchCharacter() {
        fetch(API_BASE + '/character/' + encodeURIComponent(PLAYER_ID) + '?token=' + TOKEN)
            .then(function (resp) {
                if (!resp.ok) return null;
                return resp.json();
            })
            .then(function (data) {
                if (data) {
                    cachedCharacterData = data;
                    keepExpandedState(function () {
                        updateCharacterBar(data);
                        updateCharacterTabs(data);
                    });
                }
            })
            .catch(function (err) {
                console.error('Failed to fetch character:', err);
            });
    }

    // ----- DM presence -----
    var dmLastActive = null;

    function setDmPresence(iso) {
        if (iso) dmLastActive = iso;
        renderDmPresence();
    }

    var dmWatching = false;   // the DM's session is listening for posts right now
    function renderDmPresence() {
        var el = document.getElementById('dm-presence');
        if (!el) return;
        var t = Date.parse(dmLastActive || '');
        var mins = isNaN(t) ? Infinity : Math.max(0, Math.floor((Date.now() - t) / 60000));
        el.hidden = mins === Infinity && !dmWatching;
        el.classList.toggle('dm-presence--here', mins < 2 || dmWatching);
        if (mins < 2) el.textContent = 'DM is here';
        else if (dmWatching) el.textContent = 'DM is listening';
        else if (mins < 60) el.textContent = 'DM active ' + mins + ' min ago';
        else if (mins !== Infinity) {
            var d = new Date(t);
            var when = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
            if (d.toDateString() !== new Date().toDateString()) when = d.toLocaleDateString([], { weekday: 'short' }) + ' ' + when;
            el.textContent = 'DM away since ' + when;
            el.title = 'Your posts are saved and answered when the DM is back.';
        }
    }
    setInterval(renderDmPresence, 30000);

    // ----- new-message alerts (tab badge, vibration, opt-in notifications) -----
    var BASE_TITLE = document.title;
    var unreadCount = 0;
    var notifiedIds = {};
    var swRegistration = null;
    var pushSubscribed = false;
    var pageOpenedAt = Date.now();

    function isLooking() {
        // Visible isn't enough: a tab left open behind other windows or on
        // another monitor is "visible" while nobody is reading it.
        return !document.hidden && document.hasFocus();
    }

    function notifyNew(msg, text, isPrivate) {
        if (activeTab !== 'game' && !settling) {
            var story = document.querySelector('.tab-bar__btn[data-tab="game"]');
            if (story) story.classList.add('has-news');
        }
        if (!((text || '') + '').trim()) return;
        if (msg.id) {
            if (notifiedIds[msg.id]) return;
            notifiedIds[msg.id] = true;
        }
        // Only alert for messages that arrive while the player isn't looking,
        // and never for the backlog replayed right after the page opens.
        if (isLooking() || Date.now() - pageOpenedAt < 5000) return;
        unreadCount++;
        document.title = '(' + unreadCount + ') ' + BASE_TITLE;
        try { if (navigator.vibrate) navigator.vibrate(150); } catch (e) { /* ignore */ }
        // A push-subscribed device gets the system notification from the
        // server's Web Push (sw.js); showing one here too would double it.
        if (!pushSubscribed && swRegistration && window.Notification && Notification.permission === 'granted') {
            var body = ((text || '') + '').replace(/[*_#>`]/g, '').replace(/\s+/g, ' ').trim();
            if (body.length > 140) body = body.slice(0, 137) + '…';
            try {
                swRegistration.showNotification(isPrivate ? 'The DM (private)' : 'The DM', {
                    body: body, tag: 'dm-reply', renotify: true,
                });
            } catch (e) { /* ignore */ }
        }
    }

    function clearUnread() {
        if (!isLooking()) return;
        unreadCount = 0;
        document.title = BASE_TITLE;
    }
    document.addEventListener('visibilitychange', clearUnread);
    window.addEventListener('focus', clearUnread);

    function updateNotifyButton() {
        var btn = document.getElementById('notify-btn');
        if (!btn) return;
        var on = !!(window.Notification && Notification.permission === 'granted' && swRegistration);
        btn.textContent = on ? 'Notifications: on' : 'Notify me when the DM replies';
        btn.title = on ? 'Change this in your browser settings' : '';
    }

    // Converts the VAPID public key (base64url, no padding) to the Uint8Array
    // pushManager.subscribe() requires as applicationServerKey.
    function urlBase64ToUint8Array(base64String) {
        var padding = '='.repeat((4 - base64String.length % 4) % 4);
        var base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
        var rawData = window.atob(base64);
        var outputArray = new Uint8Array(rawData.length);
        for (var i = 0; i < rawData.length; ++i) {
            outputArray[i] = rawData.charCodeAt(i);
        }
        return outputArray;
    }

    // Actual Web Push subscription — this is what lets a notification reach
    // the player with the tab fully backgrounded or closed. Registering the
    // service worker alone (registerNotifyWorker) only satisfies Android
    // Chrome's requirement that showNotification() come from a SW; without a
    // push subscription, nothing wakes that SW while the page isn't running.
    // Best-effort: browsers without Push API support (or with it disabled)
    // silently keep the old tab-title/live-socket fallback instead.
    // Let the service worker reopen this player's /play?token=... link when a
    // notification is tapped with no game tab open (sw.js reads this cache).
    function rememberPlayUrl() {
        if (!window.caches) return;
        caches.open('dm20-play-url').then(function (c) {
            return c.put('/__play-url', new Response(window.location.pathname + window.location.search));
        }).catch(function () { /* best effort */ });
    }

    function subscribeForPush(reg) {
        if (!reg || !reg.pushManager || !VAPID_PUBLIC_KEY) return;
        reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
        }).then(function (sub) {
            return fetch(API_BASE + '/push/subscribe?token=' + encodeURIComponent(TOKEN), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(sub.toJSON()),
            });
        }).then(function (res) {
            pushSubscribed = !!(res && res.ok);
            if (pushSubscribed) rememberPlayUrl();
        }).catch(function (e) {
            console.error('Push subscribe failed:', e);
        });
    }

    function registerNotifyWorker() {
        if (!('serviceWorker' in navigator)) return Promise.resolve(null);
        return navigator.serviceWorker.register('/static/sw.js').then(function (reg) {
            swRegistration = reg;
            updateNotifyButton();
            subscribeForPush(reg);
            return reg;
        }).catch(function () { return null; });
    }

    (function initNotifications() {
        var btn = document.getElementById('notify-btn');
        if (window.Notification && Notification.permission === 'granted') registerNotifyWorker();
        updateNotifyButton();
        if (!btn) return;
        btn.addEventListener('click', function () {
            if (!window.Notification || !('serviceWorker' in navigator)) {
                addSystemMessage('This browser can’t show notifications here — the tab title will show (1), (2)… when the DM replies.');
                return;
            }
            if (Notification.permission === 'denied') {
                addSystemMessage('Notifications are blocked for this site — allow them in your browser’s site settings.');
                return;
            }
            Notification.requestPermission().then(function (p) {
                if (p === 'granted') {
                    registerNotifyWorker().then(function () {
                        addSystemMessage('Notifications on — you’ll get a ping when the DM replies, even with this tab closed.');
                    });
                }
                updateNotifyButton();
            });
        });
    })();

    // ----- live sheet updates -----
    var EXPANDABLE = ['spell-entry', 'equip-slot', 'inventory-item'];
    var characterRefreshTimer = null;

    // Redrawing the sheet rebuilds every list; remember which detail rows the
    // player had open (by index within their class) and re-open them after.
    function keepExpandedState(redraw) {
        var open = {};
        EXPANDABLE.forEach(function (cls) {
            var all = document.querySelectorAll('.' + cls);
            open[cls] = [];
            for (var i = 0; i < all.length; i++) {
                if (all[i].classList.contains(cls + '--expanded')) open[cls].push(i);
            }
        });
        redraw();
        EXPANDABLE.forEach(function (cls) {
            var all = document.querySelectorAll('.' + cls);
            open[cls].forEach(function (i) {
                if (all[i]) all[i].classList.add(cls + '--expanded');
            });
        });
    }

    function scheduleCharacterRefresh(delayMs) {
        if (characterRefreshTimer) clearTimeout(characterRefreshTimer);
        characterRefreshTimer = setTimeout(function () {
            characterRefreshTimer = null;
            fetchCharacter();
        }, delayMs);
    }

    // Safety net for sockets phones put to sleep: refresh when the tab regains
    // focus, and every 60s while it is visible.
    document.addEventListener('visibilitychange', function () {
        if (!document.hidden) scheduleCharacterRefresh(200);
    });
    setInterval(function () {
        if (!document.hidden) fetchCharacter();
    }, 60000);

    function updateCharacterBar(data) {
        if (!data) return;

        // Name (with player name if available)
        if (dom.headerName && data.name) {
            var displayName = data.name;
            if (data.player_name) {
                dom.headerName.title = 'Played by ' + data.player_name;
            }
            dom.headerName.textContent = displayName;
        }

        // Subtitle (race + class)
        if (dom.headerSubtitle) {
            var parts = [];
            if (data.race) {
                var raceName = typeof data.race === 'string' ? data.race : data.race.name || '';
                if (data.race.subrace) raceName = data.race.subrace + ' ' + raceName;
                parts.push(raceName);
            }
            if (data.classes) {
                parts.push(data.classes.map(function (c) { return c.name + ' ' + c.level; }).join('/'));
            }
            dom.headerSubtitle.textContent = parts.join(' \u2022 ');
        }

        // HP
        var hp = data.hit_points_current || data.hit_points || data.hp || 0;
        var maxHp = data.hit_points_max || data.max_hit_points || data.max_hp || hp || 1;
        var hpPercent = Math.max(0, Math.min(100, (hp / maxHp) * 100));

        if (dom.hpFill) {
            dom.hpFill.style.width = hpPercent + '%';
            dom.hpFill.classList.toggle('hp-bar__fill--mid', hpPercent <= 50 && hpPercent > 25);
            dom.hpFill.classList.toggle('hp-bar__fill--low', hpPercent <= 25);
        }
        if (dom.hpText) {
            dom.hpText.textContent = hp + '/' + maxHp;
        }

        // AC
        if (dom.acValue && data.armor_class !== undefined) {
            dom.acValue.textContent = data.armor_class;
        }

        // Level
        if (dom.levelValue && data.classes) {
            var totalLevel = data.classes.reduce(function (sum, c) { return sum + (c.level || 0); }, 0);
            dom.levelValue.textContent = totalLevel;
        }

        // Speed
        if (dom.speedValue && data.speed !== undefined) {
            dom.speedValue.textContent = data.speed;
        }

        var prof = document.getElementById('stat-prof');
        if (prof && data.proficiency_bonus) prof.textContent = '+' + data.proficiency_bonus;

        // Conditions
        if (dom.conditions) {
            dom.conditions.innerHTML = '';
            var conditions = data.conditions || [];
            conditions.forEach(function (c) {
                var tag = document.createElement('span');
                tag.className = 'condition-tag';
                tag.textContent = typeof c === 'string' ? c : c.name || c;
                dom.conditions.appendChild(tag);
            });
        }
    }

    // D&D 5e skill -> ability mapping
    var SKILL_ABILITY_MAP = {
        'Acrobatics': 'dexterity', 'Animal Handling': 'wisdom',
        'Arcana': 'intelligence', 'Athletics': 'strength',
        'Deception': 'charisma', 'History': 'intelligence',
        'Insight': 'wisdom', 'Intimidation': 'charisma',
        'Investigation': 'intelligence', 'Medicine': 'wisdom',
        'Nature': 'intelligence', 'Perception': 'wisdom',
        'Performance': 'charisma', 'Persuasion': 'charisma',
        'Religion': 'intelligence', 'Sleight of Hand': 'dexterity',
        'Stealth': 'dexterity', 'Survival': 'wisdom',
    };

    var ABILITY_SHORT = {
        'strength': 'STR', 'dexterity': 'DEX', 'constitution': 'CON',
        'intelligence': 'INT', 'wisdom': 'WIS', 'charisma': 'CHA',
    };

    function getAbilityMod(abilities, abilityName) {
        var ab = (abilities || {})[abilityName];
        var score = ab ? (ab.score || 10) : 10;
        return Math.floor((score - 10) / 2);
    }

    function formatMod(mod) {
        return mod >= 0 ? '+' + mod : '' + mod;
    }

    function updateCharacterTabs(data) {
        if (!data) return;
        cachedCharacterData = data;
        updateAbilityScores(data);
        updateSavingThrows(data);
        updateSkills(data);
        updateFeatures(data);
        updateProficiencies(data);
        updateSpellcasting(data);
        updateSpellSlots(data);
        updateSpellsKnown(data);
        updateEquipment(data);
        updateInventory(data);
        updateCurrency(data);
    }

    function updateAbilityScores(data) {
        if (!dom.abilityGrid || !data.abilities) return;
        dom.abilityGrid.innerHTML = '';

        var abilityDefs = [
            { short: 'STR', full: 'strength' },
            { short: 'DEX', full: 'dexterity' },
            { short: 'CON', full: 'constitution' },
            { short: 'INT', full: 'intelligence' },
            { short: 'WIS', full: 'wisdom' },
            { short: 'CHA', full: 'charisma' },
        ];

        abilityDefs.forEach(function (a) {
            var score = (data.abilities[a.full] || {}).score || 10;
            var mod = Math.floor((score - 10) / 2);

            var el = document.createElement('div');
            el.className = 'ability-score';
            el.innerHTML =
                '<div class="ability-score__name">' + a.short + '</div>' +
                '<div class="ability-score__value">' + score + '</div>' +
                '<div class="ability-score__modifier">' + formatMod(mod) + '</div>';
            dom.abilityGrid.appendChild(el);
        });
    }

    function updateSavingThrows(data) {
        if (!dom.savingThrowsList || !data.abilities) return;
        dom.savingThrowsList.innerHTML = '';

        var profBonus = data.proficiency_bonus || 2;
        var saveProfList = (data.saving_throw_proficiencies || []).map(function (s) { return s.toLowerCase(); });

        var abilityNames = ['strength', 'dexterity', 'constitution', 'intelligence', 'wisdom', 'charisma'];
        abilityNames.forEach(function (ability) {
            var mod = getAbilityMod(data.abilities, ability);
            var isProficient = saveProfList.some(function (s) { return s.slice(0, 3) === ability.slice(0, 3); });  // 'STR' or 'strength'
            var bonus = mod + (isProficient ? profBonus : 0);

            var el = document.createElement('div');
            el.className = 'save-item' + (isProficient ? ' save-item--proficient' : '');
            el.innerHTML =
                '<span class="save-item__dot"></span>' +
                '<span class="save-item__name">' + ABILITY_SHORT[ability] + '</span>' +
                '<span class="save-item__bonus">' + formatMod(bonus) + '</span>';
            dom.savingThrowsList.appendChild(el);
        });
    }

    function updateSkills(data) {
        if (!dom.skillsList || !data.abilities) return;
        dom.skillsList.innerHTML = '';

        var profBonus = data.proficiency_bonus || 2;
        var profList = (data.skill_proficiencies || []).map(function (s) { return s.toLowerCase(); });

        var expert = (data.features || []).map(function (f) { return String(f.name || '').toLowerCase(); })
            .filter(function (n) { return n.indexOf('expertise:') === 0; }).join(' ');
        var orders = (data.features || []).map(function (f) { return String(f.name || '').toLowerCase(); }).join('|');
        var lore = Math.max(1, getAbilityMod(data.abilities, 'wisdom'));  // Thaumaturge, Magician
        var loreSkills = orders.indexOf('thaumaturge') !== -1 ? ['arcana', 'religion'] : orders.indexOf('magician') !== -1 ? ['arcana', 'nature'] : [];

        Object.keys(SKILL_ABILITY_MAP).forEach(function (skillName) {
            var ability = SKILL_ABILITY_MAP[skillName];
            var mod = getAbilityMod(data.abilities, ability);
            var isProficient = profList.indexOf(skillName.toLowerCase()) !== -1;
            var isExpert = isProficient && expert.indexOf(skillName.toLowerCase()) !== -1;
            var bonus = mod + (isProficient ? profBonus * (isExpert ? 2 : 1) : 0) + (loreSkills.indexOf(skillName.toLowerCase()) !== -1 ? lore : 0);

            var el = document.createElement('div');
            el.className = 'skill-item' + (isProficient ? ' skill-item--proficient' : '');
            el.innerHTML =
                '<span class="skill-item__dot"></span>' +
                '<span class="skill-item__name">' + skillName + '</span>' +
                '<span class="skill-item__ability">' + ABILITY_SHORT[ability] + '</span>' +
                '<span class="skill-item__bonus">' + formatMod(bonus) + '</span>';
            dom.skillsList.appendChild(el);
        });
    }

    function updateFeatures(data) {
        if (!dom.featuresList) return;
        dom.featuresList.innerHTML = '';

        var features = data.features || [];
        // features_and_traits is a legacy mirror of features — only fall back to
        // it when the structured features list is empty, otherwise every entry doubles.
        var legacyFeatures = features.length ? [] : (data.features_and_traits || []);

        features.forEach(function (f) {
            var li = document.createElement('li');
            li.className = 'feature-item';
            var html = '<span class="feature-item__name">' + escapeHtml(f.name) + '</span>';
            if (f.uses_max !== null && f.uses_max !== undefined) {
                var left = Math.max(0, f.uses_max - (f.uses_used || 0));
                var tip = f.recharge ? 'Back on a ' + f.recharge + ' rest' : '';
                if (f.recharge === 'long' && f.short_rest_regain) {
                    tip = f.short_rest_regain + ' back on a short rest, all on a long rest';
                }
                html += '<span class="feature-item__uses' + (left === 0 ? ' feature-item__uses--empty' : '') +
                    '" title="' + escapeHtml(tip) + '">' + left + '/' + f.uses_max + ' left</span>';
            }
            if (f.source) {
                html += '<span class="feature-item__source">(' + escapeHtml(f.source) + ')</span>';
            }
            if (f.description) {
                html += '<div class="feature-item__desc">' + escapeHtml(f.description) + '</div>';
            }
            li.innerHTML = html;
            dom.featuresList.appendChild(li);
        });

        legacyFeatures.forEach(function (f) {
            var li = document.createElement('li');
            li.className = 'feature-item';
            li.innerHTML = '<span class="feature-item__name">' + escapeHtml(f) + '</span>';
            dom.featuresList.appendChild(li);
        });

        if (features.length === 0 && legacyFeatures.length === 0) {
            dom.featuresList.innerHTML = '<li class="feature-item" style="color:var(--soft)">No features yet</li>';
        }
    }

    function updateProficiencies(data) {
        if (!dom.proficienciesSummary) return;
        dom.proficienciesSummary.innerHTML = '';

        var groups = [
            { label: 'Languages', items: data.languages || [] },
            { label: 'Tools', items: data.tool_proficiencies || [] },
            { label: 'Armor & Weapons', items: data.armor_proficiencies || data.weapon_proficiencies || [] },
        ];

        groups.forEach(function (g) {
            if (g.items.length === 0) return;
            var div = document.createElement('div');
            div.className = 'prof-group';
            div.innerHTML =
                '<div class="prof-group__label">' + g.label + '</div>' +
                '<div class="prof-group__items">' + g.items.map(escapeHtml).join(', ') + '</div>';
            dom.proficienciesSummary.appendChild(div);
        });

        if (dom.proficienciesSummary.children.length === 0) {
            dom.proficienciesSummary.innerHTML = '<div class="prof-group" style="color:var(--soft);font-size:0.85rem">No proficiencies recorded</div>';
        }
    }

    function updateSpellcasting(data) {
        if (!dom.spellcastingHeader) return;
        dom.spellcastingHeader.innerHTML = '';

        var ability = data.spellcasting_ability;
        if (!ability && data.classes) {
            // Infer from class
            var spellclasses = { 'wizard': 'intelligence', 'cleric': 'wisdom', 'druid': 'wisdom',
                'bard': 'charisma', 'sorcerer': 'charisma', 'warlock': 'charisma',
                'paladin': 'charisma', 'ranger': 'wisdom', 'artificer': 'intelligence' };
            data.classes.forEach(function (c) {
                if (!ability && spellclasses[c.name.toLowerCase()]) {
                    ability = spellclasses[c.name.toLowerCase()];
                }
            });
        }

        if (!ability) return;

        var profBonus = data.proficiency_bonus || 2;
        var abilityMod = getAbilityMod(data.abilities || {}, ability);
        var spellSaveDC = 8 + profBonus + abilityMod;
        var spellAttack = profBonus + abilityMod;

        var stats = [
            { label: 'Ability', value: (ABILITY_SHORT[ability] || ability).toUpperCase() },
            { label: 'Spell Save DC', value: spellSaveDC },
            { label: 'Spell Attack', value: formatMod(spellAttack) },
        ];

        stats.forEach(function (s) {
            var div = document.createElement('div');
            div.className = 'spellcasting-stat';
            div.innerHTML =
                '<div class="spellcasting-stat__label">' + s.label + '</div>' +
                '<div class="spellcasting-stat__value">' + s.value + '</div>';
            dom.spellcastingHeader.appendChild(div);
        });
    }

    function updateSpellSlots(data) {
        if (!dom.spellSlots) return;
        dom.spellSlots.innerHTML = '';

        if (!data.spell_slots) {
            dom.spellSlots.innerHTML = '<span style="font-size:0.82rem;color:var(--soft)">No spell slots</span>';
            return;
        }

        var slotLevels = Object.keys(data.spell_slots).sort(function (a, b) { return a - b; });
        if (slotLevels.length === 0) {
            dom.spellSlots.innerHTML = '<span style="font-size:0.82rem;color:var(--soft)">No spell slots</span>';
            return;
        }

        slotLevels.forEach(function (level) {
            var max = data.spell_slots[level];
            var used = (data.spell_slots_used || {})[level] || 0;
            if (max <= 0) return;

            var container = document.createElement('div');
            container.className = 'spell-slot-level';

            var label = document.createElement('div');
            label.className = 'spell-slot-level__label';
            label.textContent = level === '0' || level === 0 ? 'Cantrip' : 'Lv ' + level;
            container.appendChild(label);

            var dots = document.createElement('div');
            dots.className = 'spell-slot-level__dots';
            for (var i = 0; i < max; i++) {
                var dot = document.createElement('div');
                dot.className = 'spell-slot-dot' + (i < used ? ' spell-slot-dot--used' : '');
                dots.appendChild(dot);
            }
            container.appendChild(dots);

            dom.spellSlots.appendChild(container);
        });
    }

    function updateSpellsKnown(data) {
        if (!dom.spellsKnownList) return;
        dom.spellsKnownList.innerHTML = '';

        var spells = data.spells_known || [];
        if (spells.length === 0) {
            dom.spellsKnownList.innerHTML = '<div class="no-spells-message">No spells known</div>';
            return;
        }

        // Group by level
        var grouped = {};
        spells.forEach(function (spell) {
            var level = spell.level !== undefined ? spell.level : 0;
            if (!grouped[level]) grouped[level] = [];
            grouped[level].push(spell);
        });

        var levels = Object.keys(grouped).sort(function (a, b) { return a - b; });
        levels.forEach(function (level) {
            var group = document.createElement('div');
            group.className = 'spell-level-group';

            var header = document.createElement('div');
            header.className = 'spell-level-group__header';
            header.textContent = level === '0' || level === 0 ? 'Cantrips' : 'Level ' + level;
            group.appendChild(header);

            grouped[level].forEach(function (spell) {
                var entry = document.createElement('div');
                entry.className = 'spell-entry';

                var nameHtml = '<span class="spell-entry__name">' + escapeHtml(spell.name || spell) + '</span>';
                if (spell.school) {
                    nameHtml += ' <span class="spell-entry__school">' + escapeHtml(spell.school) + '</span>';
                }

                var tagsHtml = '<div class="spell-entry__tags">';
                if (spell.concentration) {
                    tagsHtml += '<span class="spell-entry__tag spell-entry__tag--concentration">concentration</span>';
                }
                if (spell.ritual) {
                    tagsHtml += '<span class="spell-entry__tag spell-entry__tag--ritual">ritual</span>';
                }
                tagsHtml += '</div>';

                var spellDetailHtml = '';
                if (typeof spell === 'object') {
                    var sb = [];
                    if (spell.casting_time) sb.push('<b>Cast:</b> ' + escapeHtml(spell.casting_time));
                    if (spell.range !== undefined && spell.range !== null && spell.range !== '') sb.push('<b>Range:</b> ' + (spell.range === 0 ? 'self or touch' : escapeHtml(String(spell.range)) + (typeof spell.range === 'number' ? ' ft' : '')));
                    if (spell.duration) sb.push('<b>Duration:</b> ' + escapeHtml(spell.duration));
                    if (spell.components && spell.components.length) sb.push('<b>Components:</b> ' + escapeHtml(spell.components.join(', ')) + (spell.material_components ? ' (' + escapeHtml(spell.material_components) + ')' : ''));
                    if (sb.length || spell.description) {
                        spellDetailHtml = '<div class="spell-entry__detail">' +
                            (sb.length ? '<div class="spell-entry__meta-line">' + sb.join(' &nbsp;&middot;&nbsp; ') + '</div>' : '') +
                            (spell.description ? '<div class="spell-entry__desc">' + escapeHtml(spell.description) + '</div>' : '') +
                            '</div>';
                        entry.classList.add('spell-entry--expandable');
                        entry.addEventListener('click', function () { entry.classList.toggle('spell-entry--expanded'); });
                    }
                }
                entry.innerHTML = '<div>' + nameHtml + '</div>' + tagsHtml + spellDetailHtml;
                group.appendChild(entry);
            });

            dom.spellsKnownList.appendChild(group);
        });
    }

    function updateEquipment(data) {
        if (!dom.equipmentSlots) return;
        dom.equipmentSlots.innerHTML = '';

        var equipment = data.equipment || {};
        var slotDefs = [
            { key: 'weapon_main', label: 'Main Hand' },
            { key: 'weapon_off', label: 'Off Hand' },
            { key: 'armor', label: 'Armor' },
            { key: 'shield', label: 'Shield' },
        ];

        var hasAny = false;
        slotDefs.forEach(function (slot) {
            var item = equipment[slot.key];
            if (item || hasAny) hasAny = true;

            var el = document.createElement('div');
            el.className = 'equip-slot';

            var itemName = '';
            if (item) {
                itemName = typeof item === 'string' ? item : item.name || item;
            }

            var equipDetailHtml = '';
            if (item && typeof item === 'object' && (item.description || item.value || (item.properties && Object.keys(item.properties).length))) {
                var eb = [];
                if (item.value) eb.push('<b>Value:</b> ' + escapeHtml(String(item.value)));
                if (item.weight) eb.push('<b>Weight:</b> ' + escapeHtml(String(item.weight)) + ' lb');
                if (item.properties) {
                    Object.keys(item.properties).forEach(function (k) {
                        eb.push('<b>' + escapeHtml(k) + ':</b> ' + escapeHtml(String(item.properties[k])));
                    });
                }
                equipDetailHtml = '<div class="equip-slot__detail">' +
                    (eb.length ? '<div class="equip-slot__meta-line">' + eb.join(' &nbsp;&middot;&nbsp; ') + '</div>' : '') +
                    (item.description ? '<div class="equip-slot__desc">' + escapeHtml(item.description) + '</div>' : '') +
                    '</div>';
                el.classList.add('equip-slot--expandable');
                el.addEventListener('click', function () { el.classList.toggle('equip-slot--expanded'); });
            }

            el.innerHTML =
                '<span class="equip-slot__label">' + slot.label + '</span>' +
                '<span class="equip-slot__item' + (!itemName ? ' equip-slot__item--empty' : '') + '">' +
                (itemName ? escapeHtml(itemName) : 'Empty') + '</span>' + equipDetailHtml;
            dom.equipmentSlots.appendChild(el);
        });

        // Also show any equipped items from inventory
        var inv = data.inventory || [];
        inv.forEach(function (item) {
            if (typeof item === 'object' && item.equipped) {
                var alreadyShown = slotDefs.some(function (s) {
                    var eq = equipment[s.key];
                    return eq && (eq === item.name || (eq && eq.name === item.name));
                });
                if (!alreadyShown) {
                    var el = document.createElement('div');
                    el.className = 'equip-slot';
                    el.innerHTML =
                        '<span class="equip-slot__label">Equipped</span>' +
                        '<span class="equip-slot__item">' + escapeHtml(item.name) + '</span>';
                    dom.equipmentSlots.appendChild(el);
                }
            }
        });
    }

    function updateInventory(data) {
        if (!dom.inventoryList) return;
        dom.inventoryList.innerHTML = '';

        var inventory = data.inventory || [];
        if (inventory.length === 0) {
            dom.inventoryList.innerHTML = '<li class="inventory-item" style="color:var(--soft);justify-content:center">Inventory is empty</li>';
            return;
        }

        inventory.forEach(function (item) {
            var li = document.createElement('li');
            li.className = 'inventory-item';

            var name = typeof item === 'string' ? item : item.name || item;
            var isObj = typeof item === 'object';
            var qty = (isObj && item.quantity > 1) ? 'x' + item.quantity : '';
            var weight = (isObj && item.weight) ? item.weight + ' lb' : '';
            var type = (isObj && item.type) ? item.type : '';
            var equipped = (isObj && item.equipped);

            var html = '<div class="inventory-item__info">';
            html += '<span class="inventory-item__name">' + escapeHtml(name) + '</span>';
            if (type) html += '<span class="inventory-item__type">' + escapeHtml(type) + '</span>';
            html += '</div>';
            html += '<div class="inventory-item__meta">';
            if (equipped) html += '<span class="inventory-item__equipped-badge">in use</span>';
            if (qty) html += '<span class="inventory-item__qty">' + qty + '</span>';
            if (weight) html += '<span class="inventory-item__weight">' + weight + '</span>';
            html += '</div>';

            if (isObj && (item.description || item.value || (item.properties && Object.keys(item.properties).length))) {
                var ib = [];
                if (item.value) ib.push('<b>Value:</b> ' + escapeHtml(String(item.value)));
                var itype = item.item_type || item.type;
                if (itype) ib.push('<b>Type:</b> ' + escapeHtml(itype));
                if (item.properties) {
                    Object.keys(item.properties).forEach(function (k) {
                        ib.push('<b>' + escapeHtml(k) + ':</b> ' + escapeHtml(String(item.properties[k])));
                    });
                }
                html += '<div class="inventory-item__detail">' +
                    (ib.length ? '<div class="inventory-item__meta-line">' + ib.join(' &nbsp;&middot;&nbsp; ') + '</div>' : '') +
                    (item.description ? '<div class="inventory-item__desc">' + escapeHtml(item.description) + '</div>' : '') +
                    '</div>';
                li.classList.add('inventory-item--expandable');
                li.addEventListener('click', function () { li.classList.toggle('inventory-item--expanded'); });
            }

            li.innerHTML = html;
            dom.inventoryList.appendChild(li);
        });
    }

    function updateCurrency(data) {
        if (!dom.currencyDisplay || !dom.currencySection) return;

        var currency = data.currency || data.gold || null;
        if (!currency) {
            dom.currencySection.style.display = 'none';
            return;
        }

        dom.currencySection.style.display = 'block';
        dom.currencyDisplay.innerHTML = '';

        if (typeof currency === 'number') {
            // Simple gold amount
            var el = document.createElement('div');
            el.className = 'currency-item';
            el.innerHTML = '<span class="currency-item__value">' + currency + '</span><span class="currency-item__label">GP</span>';
            dom.currencyDisplay.appendChild(el);
        } else if (typeof currency === 'object') {
            var coins = [
                { key: 'pp', label: 'PP' },
                { key: 'gp', label: 'GP' },
                { key: 'ep', label: 'EP' },
                { key: 'sp', label: 'SP' },
                { key: 'cp', label: 'CP' },
            ];
            coins.forEach(function (c) {
                var val = currency[c.key];
                if (val !== undefined && val > 0) {
                    var el = document.createElement('div');
                    el.className = 'currency-item';
                    el.innerHTML = '<span class="currency-item__value">' + val + '</span><span class="currency-item__label">' + c.label + '</span>';
                    dom.currencyDisplay.appendChild(el);
                }
            });
        }
    }


    // ===== Combat State =====

    let combatActive = false;
    let simultaneousTimer = null;

    function updateCombatState(data) {
        if (!data || !dom.combatBanner) return;

        if (!data.active) {
            if (combatActive) {
                addSystemMessage('Combat ended');
            }
            combatActive = false;
            dom.combatBanner.classList.remove('combat-banner--active');
            dom.combatBanner.classList.remove('combat-banner--your-turn');
            dom.combatBanner.classList.remove('combat-banner--waiting');
            dom.combatBanner.classList.remove('combat-banner--simultaneous');
            enableActionInput();
            clearSimultaneousTimer();
            return;
        }

        combatActive = true;
        dom.combatBanner.classList.add('combat-banner--active');

        if (data.mode === 'simultaneous') {
            renderSimultaneousMode(data);
        } else {
            renderTurnBasedMode(data);
        }
    }

    function renderTurnBasedMode(data) {
        var isMyTurn = data.your_turn === true;

        dom.combatBanner.classList.remove('combat-banner--simultaneous');
        dom.combatBanner.classList.toggle('combat-banner--your-turn', isMyTurn);
        dom.combatBanner.classList.toggle('combat-banner--waiting', !isMyTurn);
        clearSimultaneousTimer();

        if (dom.combatInfo) {
            var roundText = data.round ? ' &mdash; Round ' + data.round : '';
            if (isMyTurn) {
                dom.combatInfo.innerHTML =
                    '<span class="combat-banner__your-turn-text">YOUR TURN</span>' +
                    roundText;
            } else {
                var current = data.current_turn || 'Unknown';
                dom.combatInfo.innerHTML =
                    'Waiting for <span class="combat-banner__current">' +
                    escapeHtml(current) + '</span>' + roundText;
            }
        }

        if (isMyTurn) {
            enableActionInput();
        } else {
            disableActionInput();
        }

        renderInitiativeList(data.initiative, data.current_turn);
    }

    function renderSimultaneousMode(data) {
        dom.combatBanner.classList.remove('combat-banner--your-turn');
        dom.combatBanner.classList.remove('combat-banner--waiting');
        dom.combatBanner.classList.add('combat-banner--simultaneous');

        if (dom.combatInfo) {
            var prompt = data.prompt || 'Everyone act simultaneously!';
            var submitted = data.submitted || [];
            var waiting = data.waiting_for || [];
            var iHaveSubmitted = submitted.indexOf(PLAYER_ID) !== -1 || submitted.indexOf(PLAYER_NAME) !== -1;

            dom.combatInfo.innerHTML =
                '<div class="combat-banner__prompt">' + escapeHtml(prompt) + '</div>' +
                '<div class="combat-banner__simul-status">' +
                'Submitted: ' + (submitted.length > 0 ? submitted.map(escapeHtml).join(', ') : 'none') +
                ' &mdash; Waiting: ' + (waiting.length > 0 ? waiting.map(escapeHtml).join(', ') : 'none') +
                '</div>';

            if (iHaveSubmitted) {
                disableActionInput();
            } else {
                enableActionInput();
            }
        }

        if (data.timeout_seconds && !simultaneousTimer) {
            startSimultaneousTimer(data.timeout_seconds);
        }

        if (dom.initiativeList) {
            dom.initiativeList.innerHTML = '';
        }
    }

    function renderInitiativeList(initiative, currentTurn) {
        if (!dom.initiativeList || !initiative) return;
        dom.initiativeList.innerHTML = '';

        initiative.forEach(function (entry) {
            var el = document.createElement('div');
            el.className = 'initiative-entry';

            var id = entry.id || entry.name || entry;
            var name = entry.name || id;

            if (id === currentTurn) el.classList.add('initiative-entry--current');
            if (id === PLAYER_ID || id === PLAYER_NAME || name === PLAYER_NAME) el.classList.add('initiative-entry--self');

            var hp = entry.hp || 0;
            var maxHp = entry.max_hp || 1;
            var hpPercent = Math.max(0, Math.min(100, (hp / maxHp) * 100));
            var hpColor = hpPercent > 50 ? '#28a745' : (hpPercent > 25 ? '#e6a817' : '#c53131');

            var conditionsHtml = '';
            if (entry.conditions && entry.conditions.length > 0) {
                conditionsHtml = '<div class="initiative-entry__conditions">' +
                    entry.conditions.map(function (c) {
                        return '<span class="initiative-entry__condition">' + escapeHtml(c) + '</span>';
                    }).join('') + '</div>';
            }

            el.innerHTML =
                '<div class="initiative-entry__header">' +
                '<span class="initiative-entry__name">' + escapeHtml(name) + '</span>' +
                '<span class="initiative-entry__init">' + (entry.initiative || 0) + '</span>' +
                '</div>' +
                '<div class="initiative-entry__stats">' +
                '<div class="initiative-entry__hp-bar">' +
                '<div class="initiative-entry__hp-fill" style="width:' + hpPercent + '%;background:' + hpColor + '"></div>' +
                '</div>' +
                '<span class="initiative-entry__hp-text">' + hp + '/' + maxHp + '</span>' +
                '<span class="initiative-entry__ac">AC ' + (entry.ac || '?') + '</span>' +
                '</div>' +
                conditionsHtml;

            dom.initiativeList.appendChild(el);
        });
    }

    function enableActionInput() {
        if (dom.actionInput) {
            dom.actionInput.disabled = false;
            dom.actionInput.placeholder = 'What do you do?';
        }
        if (dom.actionSend) dom.actionSend.disabled = false;
        if (domMic && sttSupported && !sttDenied) domMic.disabled = false;
        var overlay = document.querySelector('.turn-gate-overlay');
        if (overlay) overlay.classList.remove('turn-gate-overlay--active');
    }

    function disableActionInput() {
        if (dom.actionInput) {
            dom.actionInput.disabled = true;
            dom.actionInput.placeholder = 'Waiting for your turn...';
        }
        if (dom.actionSend) dom.actionSend.disabled = true;
        if (domMic) domMic.disabled = true;
        // Stop STT if listening while input gets disabled
        if (sttListening && sttRecognition) {
            sttRecognition.abort();
            stopSTT();
        }
        var overlay = document.querySelector('.turn-gate-overlay');
        if (overlay) overlay.classList.add('turn-gate-overlay--active');
    }

    function startSimultaneousTimer(seconds) {
        clearSimultaneousTimer();
        var timerEl = document.querySelector('.countdown-timer');
        if (!timerEl) return;

        var remaining = seconds;
        timerEl.style.display = 'block';
        timerEl.textContent = formatCountdown(remaining);

        simultaneousTimer = setInterval(function () {
            remaining--;
            if (remaining <= 0) {
                clearSimultaneousTimer();
                timerEl.textContent = 'Time up!';
            } else {
                timerEl.textContent = formatCountdown(remaining);
            }
        }, 1000);
    }

    function clearSimultaneousTimer() {
        if (simultaneousTimer) {
            clearInterval(simultaneousTimer);
            simultaneousTimer = null;
        }
        var timerEl = document.querySelector('.countdown-timer');
        if (timerEl) timerEl.style.display = 'none';
    }

    function formatCountdown(seconds) {
        var m = Math.floor(seconds / 60);
        var s = seconds % 60;
        return m + ':' + (s < 10 ? '0' : '') + s;
    }


    // ===== Audio Playback =====

    function getAudioContext() {
        if (!audioContext) {
            try {
                audioContext = new (window.AudioContext || window.webkitAudioContext)();
            } catch (e) {
                console.warn('Web Audio API not available:', e);
                return null;
            }
        }
        // Resume if suspended (browser autoplay policy)
        if (audioContext.state === 'suspended') {
            audioContext.resume();
        }
        return audioContext;
    }

    function base64ToArrayBuffer(base64) {
        var binary = atob(base64);
        var bytes = new Uint8Array(binary.length);
        for (var i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes.buffer;
    }

    function handleAudioChunk(msg) {
        if (audioMuted) return;

        // Simple single-message audio (no chunking metadata) — route through Web Audio API queue
        if (!msg.total_chunks && !msg.sequence) {
            try {
                var bytes = Uint8Array.from(atob(msg.data), function (c) { return c.charCodeAt(0); });
                queueAudioPlayback(bytes.buffer);
            } catch (e) {
                console.warn("Audio decode failed:", e);
            }
            return;
        }

        // Chunked audio reassembly
        var seq = msg.sequence || 0;
        var total = msg.total_chunks || 1;

        // Use a simple stream ID based on the first chunk's arrival
        // (all chunks of a single synthesis share the same total_chunks + duration_ms)
        var streamId = 'stream_' + total + '_' + (msg.duration_ms || 0);

        if (!audioChunkBuffers[streamId]) {
            audioChunkBuffers[streamId] = {
                chunks: new Array(total),
                received: 0,
                total: total,
                format: msg.format || 'wav',
                sampleRate: msg.sample_rate || 24000,
            };
        }

        var stream = audioChunkBuffers[streamId];
        stream.chunks[seq] = base64ToArrayBuffer(msg.data);
        stream.received++;

        // All chunks received — reassemble and queue for playback
        if (stream.received >= stream.total) {
            var totalSize = 0;
            stream.chunks.forEach(function (buf) {
                if (buf) totalSize += buf.byteLength;
            });

            var combined = new Uint8Array(totalSize);
            var offset = 0;
            stream.chunks.forEach(function (buf) {
                if (buf) {
                    combined.set(new Uint8Array(buf), offset);
                    offset += buf.byteLength;
                }
            });

            delete audioChunkBuffers[streamId];
            queueAudioPlayback(combined.buffer);
        }
    }

    function queueAudioPlayback(arrayBuffer) {
        audioPlaybackQueue.push(arrayBuffer);
        if (!isPlayingAudio) {
            playNextAudio();
        }
    }

    function playNextAudio() {
        if (audioPlaybackQueue.length === 0) {
            isPlayingAudio = false;
            return;
        }

        isPlayingAudio = true;
        var ctx = getAudioContext();
        if (!ctx) {
            audioPlaybackQueue.length = 0;
            isPlayingAudio = false;
            return;
        }

        var buffer = audioPlaybackQueue.shift();

        ctx.decodeAudioData(buffer, function (audioBuffer) {
            var source = ctx.createBufferSource();
            source.buffer = audioBuffer;
            source.connect(ctx.destination);
            source.onended = function () {
                playNextAudio();
            };
            source.start(0);
        }, function (err) {
            console.warn('Failed to decode audio:', err);
            playNextAudio();
        });
    }


    // ===== Speech-to-Text (STT) =====

    var sttSupported = false;
    var sttRecognition = null;
    var sttListening = false;
    var sttDenied = false;

    var domMic = null;
    var domMicDot = null;
    var domTranscriptPreview = null;
    var finalTranscript = '';  // accumulated transcript across continuous results

    function initSTT() {
        var SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!SpeechRecognition) {
            // STT not available — mic button stays hidden, text input works normally
            return;
        }

        sttSupported = true;
        sttRecognition = new SpeechRecognition();
        sttRecognition.continuous = true;
        sttRecognition.interimResults = true;
        sttRecognition.maxAlternatives = 1;

        // Default to browser locale, fallback to en-US
        var lang = navigator.language || 'en-US';
        sttRecognition.lang = lang;

        // Cache DOM references
        domMic = $('.action-bar__mic');
        domMicDot = $('.mic-listening-dot');
        domTranscriptPreview = $('.voice-transcript-preview');

        // Show mic button — hold-to-talk (press and hold to record, release to send)
        if (domMic) {
            domMic.hidden = false;
            // Desktop: mousedown to start, mouseup/mouseleave to stop
            domMic.addEventListener('mousedown', function (e) {
                e.preventDefault();
                startSTT();
            });
            domMic.addEventListener('mouseup', function () {
                if (sttListening) sttRecognition.stop();
            });
            domMic.addEventListener('mouseleave', function () {
                if (sttListening) sttRecognition.stop();
            });
            // Mobile: touchstart to start, touchend to stop
            domMic.addEventListener('touchstart', function (e) {
                e.preventDefault();
                startSTT();
            });
            domMic.addEventListener('touchend', function (e) {
                e.preventDefault();
                if (sttListening) sttRecognition.stop();
            });
            // Prevent context menu on long-press (mobile)
            domMic.addEventListener('contextmenu', function (e) { e.preventDefault(); });
        }

        sttRecognition.onresult = function (event) {
            var interimTranscript = '';

            for (var i = event.resultIndex; i < event.results.length; i++) {
                var t = event.results[i][0].transcript;
                if (event.results[i].isFinal) {
                    finalTranscript += t + ' ';
                } else {
                    interimTranscript = t;
                }
            }

            // Show running transcript while holding
            showTranscriptPreview((finalTranscript + interimTranscript).trim() || 'Listening...');
        };

        sttRecognition.onerror = function (event) {
            if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
                sttDenied = true;
                if (domMic) {
                    domMic.classList.add('action-bar__mic--denied');
                    domMic.title = 'Microphone access denied';
                }
            } else if (event.error === 'no-speech') {
                // Timeout — no speech detected, just stop quietly
            } else {
                console.warn('STT error:', event.error);
            }
            stopSTT();
        };

        sttRecognition.onend = function () {
            // Recognition ended — submit whatever was accumulated, then clean up
            var toSend = finalTranscript.trim();
            finalTranscript = '';
            if (toSend) {
                hideTranscriptPreview();
                submitVoiceAction(toSend);
            }
            if (sttListening) {
                stopSTT();
            }
        };
    }

    function toggleSTT() {
        if (sttDenied || !sttSupported) return;

        if (sttListening) {
            sttRecognition.abort();
            stopSTT();
        } else {
            startSTT();
        }
    }

    function startSTT() {
        if (!sttRecognition || sttListening || sttDenied) return;

        // Ensure AudioContext is resumed (needed for some browsers)
        getAudioContext();

        finalTranscript = '';  // reset accumulated transcript on each new hold

        try {
            sttRecognition.start();
            sttListening = true;

            if (domMic) {
                domMic.classList.add('action-bar__mic--listening');
            }
            if (domMicDot) {
                domMicDot.hidden = false;
            }
            showTranscriptPreview('Listening...');
        } catch (e) {
            console.warn('Failed to start STT:', e);
            stopSTT();
        }
    }

    function stopSTT() {
        sttListening = false;

        if (domMic) {
            domMic.classList.remove('action-bar__mic--listening');
        }
        if (domMicDot) {
            domMicDot.hidden = true;
        }
        hideTranscriptPreview();
    }

    function submitVoiceAction(text) {
        if (!text) return;

        // Use the same action submission path, but add voice source
        if (dom.actionInput) {
            dom.actionInput.disabled = true;
        }
        if (dom.actionSend) dom.actionSend.disabled = true;
        setActionStatus('Sending...', 'queued');

        fetch(API_BASE + '/action', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + TOKEN,
            },
            body: JSON.stringify({ action: text, source: 'voice' }),
        })
            .then(function (resp) { return resp.json(); })
            .then(function (data) {
                if (data.success) {
                    pendingActionId = data.action_id;
                    setActionStatus('Action sent', 'queued');
                    setTimeout(function () {
                        if (pendingActionId === data.action_id) {
                            setActionStatus('', '');
                        }
                    }, 3000);

                    addOwnPost(data.action_id, text, new Date().toISOString(), false);
                } else {
                    setActionStatus('Error: ' + (data.error || 'Unknown'), 'error');
                }
            })
            .catch(function (err) {
                setActionStatus('Failed to send action', 'error');
                console.error('Voice action submission error:', err);
            })
            .finally(function () {
                if (dom.actionInput) dom.actionInput.disabled = false;
                if (dom.actionSend) dom.actionSend.disabled = false;
            });
    }

    function showTranscriptPreview(text) {
        if (!domTranscriptPreview) return;
        domTranscriptPreview.textContent = text;
        domTranscriptPreview.hidden = false;
        domTranscriptPreview.classList.toggle('voice-transcript-preview--active', text !== 'Listening...');
    }

    function hideTranscriptPreview() {
        if (!domTranscriptPreview) return;
        domTranscriptPreview.hidden = true;
        domTranscriptPreview.textContent = '';
        domTranscriptPreview.classList.remove('voice-transcript-preview--active');
    }


    // ===== Event Listeners =====

    function initEventListeners() {
        // Action form
        if (dom.actionForm) {
            dom.actionForm.addEventListener('submit', function (e) {
                e.preventDefault();
                submitAction();
            });
        }
        if (dom.actionInput) {
            // A draft survives a reload or a phone that drops the page.
            var DRAFT = 'dm20-draft-' + PLAYER_ID;
            dom.actionInput.value = sessionStorage.getItem(DRAFT) || '';
            dom.actionInput.addEventListener('input', function () {
                sessionStorage.setItem(DRAFT, dom.actionInput.value);
                fitInput();
            });
            dom.actionForm.addEventListener('submit', function () { sessionStorage.removeItem(DRAFT); });
            // Enter sends from a real keyboard; on a phone it starts a new line.
            dom.actionInput.addEventListener('keydown', function (e) {
                if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && window.matchMedia('(pointer: fine)').matches) {
                    e.preventDefault();
                    dom.actionForm.requestSubmit();
                }
            });
            fitInput();
        }
        if (dom.narrativeFeed) dom.narrativeFeed.addEventListener('scroll', markSeen, { passive: true });
        var jump = document.getElementById('jump');
        if (jump) jump.addEventListener('click', function () {
            if (jumpTo) dom.narrativeFeed.scrollTop = jumpTo.offsetTop - dom.narrativeFeed.offsetTop - 10;
            hideJump();
        });

        // Tab bar buttons
        $$('.tab-bar__btn').forEach(function (btn) {
            btn.addEventListener('click', function () {
                switchTab(btn.dataset.tab);
            });
        });

        // Private mode button — toggle DM-only message mode
        if (dom.privateBtn) {
            dom.privateBtn.addEventListener('click', function () {
                isPrivateMode = !isPrivateMode;
                dom.privateBtn.classList.toggle('action-bar__private-toggle--active', isPrivateMode);
                dom.privateBtn.setAttribute('aria-pressed', String(isPrivateMode));
                dom.actionForm.parentNode.classList.toggle('action-bar--whisper', isPrivateMode);
                if (dom.actionInput) {
                    dom.actionInput.placeholder = isPrivateMode
                        ? 'Only the DM sees this'
                        : 'What do you do?';
                    dom.actionInput.focus();
                }
            });
        }

        // Mute button
        if (dom.muteBtn) {
            dom.muteBtn.textContent = audioMuted ? 'Read aloud: off' : 'Read aloud: on';
            dom.muteBtn.addEventListener('click', function () {
                audioMuted = !audioMuted;
                localStorage.setItem('audioMuted', audioMuted);
                dom.muteBtn.textContent = audioMuted ? 'Read aloud: off' : 'Read aloud: on';
            });
        }
    }


    // ===== Init =====

    function init() {
        initEventListeners();
        initSTT();
        connect();
        fetchCharacter();   // the sheet doesn't need the socket
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
