/**
 * The table around the story: whose turn it is, where everyone stands, what the party knows.
 *
 * Reads GET /table (a snapshot built for this player only) and redraws. app.js calls
 * DM20Table.refresh() when the server says something changed; a slow poll covers phones
 * whose socket went to sleep.
 */
(function () {
    'use strict';

    var TOKEN = (window.PARTY_CONFIG || {}).token || '';
    var $ = function (id) { return document.getElementById(id); };
    var last = '';
    var selected = null;
    var timer = null;

    function el(tag, cls, text) {
        var n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text !== undefined) n.textContent = text;
        return n;
    }
    var SVG = 'http://www.w3.org/2000/svg';
    function svg(tag, attrs, text) {
        var n = document.createElementNS(SVG, tag);
        Object.keys(attrs || {}).forEach(function (k) { n.setAttribute(k, attrs[k]); });
        if (text !== undefined) n.textContent = text;
        return n;
    }

    function refresh(delay) {
        clearTimeout(timer);
        timer = setTimeout(load, delay || 0);
    }

    function load() {
        fetch('/table?token=' + encodeURIComponent(TOKEN))
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (data) {
                if (!data) return;
                if (window.DM20App) window.DM20App.onTable(data);
                var key = JSON.stringify([data.table, data.combat, data.party, data.queue]);
                if (key === last) return;
                last = key;
                draw(data);
            })
            .catch(function () { /* offline: the next event or poll tries again */ });
    }

    function draw(d) {
        var t = d.table || {};
        $('scene-line').textContent = [t.place, t.time].filter(Boolean).join(', ');
        drawTurn(d);
        drawMap(t, d);
        drawJournal(t, d);
    }

    // ----- whose turn -----
    function drawTurn(d) {
        var c = d.combat || {}, box = $('turn'), now = $('turn-now'), order = $('turn-order');
        var others = d.queue || [];
        order.textContent = '';
        if (!c.active) {
            box.hidden = others.length === 0;
            box.className = 'turn turn--quiet';
            now.textContent = others.length ? 'The DM has a message from ' + list(others) + ' to answer.' : '';
            return;
        }
        box.hidden = false;
        box.className = 'turn' + (c.your_turn ? ' turn--yours' : '');
        now.textContent = '';
        now.appendChild(el('strong', '', c.your_turn ? 'Your turn' : (c.current || 'Someone') + '’s turn'));
        now.appendChild(el('span', '', 'Round ' + c.round));
        c.order.forEach(function (o) {
            var li = el('li', 'turn__who' + (o.current ? ' is-now' : '') + (o.you ? ' is-you' : '') +
                (o.pc ? '' : ' is-foe') + (o.down ? ' is-down' : ''), o.you ? 'You' : first(o.name));
            if (o.down) li.title = 'Down';
            order.appendChild(li);
            if (o.current && li.scrollIntoView) {
                order.scrollLeft = Math.max(0, li.offsetLeft - order.offsetWidth / 2);
            }
        });
    }

    function list(names) {
        return names.length < 2 ? names.join('') : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
    }
    function first(name) { return name.length > 14 ? name.split(' ')[0] : name; }

    // ----- map -----
    function me(t, d) {
        var mine = (d.party || []).filter(function (p) { return p.you; })[0];
        return mine ? (t.who || []).filter(function (w) { return w.name === mine.name; })[0] : null;
    }
    function feet(a, b) { return 5 * Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1])); }

    function drawMap(t, d) {
        var box = $('map-box'), note = $('map-note'), ul = $('map-who');
        box.textContent = ''; ul.textContent = ''; note.textContent = '';
        var who = t.who || [], my = me(t, d), m = t.map;
        var turnNow = (d.combat || {}).active ? d.combat.current : null;
        if (m && m.w && m.h) {
            var S = 40, pad = 2;
            var g = svg('svg', { viewBox: -pad + ' ' + -pad + ' ' + (m.w * S + 2 * pad) + ' ' + (m.h * S + 2 * pad),
                role: 'img', 'aria-label': 'Map of ' + (t.place || 'the scene') });
            g.appendChild(svg('rect', { x: 0, y: 0, width: m.w * S, height: m.h * S, class: 'map-floor' }));
            for (var x = 1; x < m.w; x++) g.appendChild(svg('line', { x1: x * S, y1: 0, x2: x * S, y2: m.h * S, class: 'map-grid' }));
            for (var y = 1; y < m.h; y++) g.appendChild(svg('line', { x1: 0, y1: y * S, x2: m.w * S, y2: y * S, class: 'map-grid' }));
            m.features.forEach(function (f) {
                var w = (f.w || 1) * S, h = (f.h || 1) * S;
                g.appendChild(svg('rect', { x: f.x * S, y: f.y * S, width: w, height: h, class: 'map-f map-f--' + String(f.kind).replace(/[^a-z]/g, '') }));
            });
            m.features.forEach(function (f) {
                if (!f.name) return;
                var at = labelSpot(f, m, who, S);
                g.appendChild(svg('text', { x: at.x, y: at.y, class: 'map-label', 'text-anchor': 'middle' }, f.name));
            });
            who.forEach(function (w) {
                if (!w.xy) return;
                var cx = (w.xy[0] + 0.5) * S, cy = (w.xy[1] + 0.5) * S;
                var side = my && w.name === my.name ? 'you' : w.side || 'other';
                var tok = svg('g', { class: 'map-tok map-tok--' + side + (w.name === turnNow ? ' is-now' : '') +
                    (w.name === selected ? ' is-picked' : ''), tabindex: 0, role: 'button', 'aria-label': w.name });
                tok.appendChild(svg('circle', { cx: cx, cy: cy, r: S * 0.42 }));
                tok.appendChild(svg('text', { x: cx, y: cy }, initials(w.name, who)));
                var pick = function () { selected = selected === w.name ? null : w.name; drawMap(t, d); };
                tok.addEventListener('click', pick);
                tok.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
                g.appendChild(tok);
            });
            box.className = 'map-box';
            box.appendChild(g);
            note.textContent = 'One square is 5 feet. Tap someone to see how far they are.';
        } else {
            box.className = 'map-empty';
            box.appendChild(el('p', '', who.length ? 'No map drawn for this scene. Here is where everyone is:' : 'No map yet. When a scene needs one, it appears here.'));
        }
        who.forEach(function (w) {
            var isMe = my && w.name === my.name;
            var li = el('li', (w.name === selected ? 'is-picked ' : '') + 'side-' + (isMe ? 'you' : w.side || 'other'));
            li.appendChild(el('b', '', isMe ? 'You' : w.name));
            var bits = [];
            if (w.at) bits.push(w.at);
            if (!isMe && my && my.xy && w.xy) bits.push(feet(my.xy, w.xy) + ' ft from you');
            li.appendChild(el('span', '', bits.join(' · ')));
            ul.appendChild(li);
        });
    }

    // Where a feature's name can be read: on the feature if no one is standing there, else just off it.
    function labelSpot(f, m, who, S) {
        var w = (f.w || 1), h = (f.h || 1), half = f.name.length * 3.5 + 3;
        var x = Math.min(Math.max((f.x + w / 2) * S, half), m.w * S - half), best = null;
        var rows = [];
        if (w * S >= half * 1.6) for (var r = 0; r < h; r++) rows.push((f.y + r + 0.5) * S);
        rows.push((f.y - 0.25) * S, (f.y + h + 0.25) * S);
        rows.forEach(function (y) {
            if (best || y < 8 || y > m.h * S - 8) return;
            var hit = who.some(function (t) {
                return t.xy && Math.abs((t.xy[0] + 0.5) * S - x) < half + S * 0.42 && Math.abs((t.xy[1] + 0.5) * S - y) < S * 0.42 + 7;
            });
            if (!hit) best = y;
        });
        return { x: x, y: best === null ? rows[0] : best };
    }

    function initials(name, who) {
        var words = name.replace(/^the /i, '').split(/\s+/);
        var tail = /^\d+$/.test(words[words.length - 1]) ? words[words.length - 1] : '';
        var a = words[0].slice(0, tail ? 1 : 2);
        return a.charAt(0).toUpperCase() + a.slice(1) + tail;
    }

    // ----- journal -----
    var HEADS = { goal: 'What you are after', lead: 'Leads', promise: 'Promises', debt: 'Debts' };
    function section(parent, title) {
        var s = el('section', 'sheet-section');
        s.appendChild(el('h3', 'sheet-section__title', title));
        parent.appendChild(s);
        return s;
    }

    function drawJournal(t, d) {
        var j = $('journal');
        j.textContent = '';
        if (t.place) {
            var where = section(j, 'Now');
            where.appendChild(el('p', 'journal__now', t.place));
            where.appendChild(el('p', 'journal__when', 'Day ' + t.day + ', ' + t.time));
        }
        if ((d.party || []).length > 1) {
            var ps = section(j, 'The party'), pl = el('ul', 'party-list');
            d.party.forEach(function (p) {
                var li = el('li'), pct = Math.max(0, Math.min(100, 100 * p.hp / Math.max(1, p.max)));
                li.appendChild(el('b', '', p.name + (p.you ? ' (you)' : '')));
                var bar = el('span', 'mini-hp' + (pct <= 25 ? ' is-low' : pct <= 50 ? ' is-mid' : ''));
                var fill = el('i'); fill.style.width = pct + '%'; bar.appendChild(fill);
                li.appendChild(bar);
                li.appendChild(el('span', 'party-list__hp', p.hp <= 0 ? 'down' : p.hp + '/' + p.max));
                if (p.conditions.length) li.appendChild(el('em', '', p.conditions.join(', ')));
                pl.appendChild(li);
            });
            ps.appendChild(pl);
        }
        Object.keys(HEADS).forEach(function (kind) {
            var items = (t.threads || []).filter(function (x) { return x.kind === kind; });
            if (!items.length) return;
            var ul = el('ul', 'journal__list');
            items.forEach(function (x) { ul.appendChild(el('li', '', x.text)); });
            section(j, HEADS[kind]).appendChild(ul);
        });
        if ((t.known || []).length) {
            var ks = section(j, 'People and places');
            t.known.forEach(function (k) {
                var det = el('details', 'journal__who');
                det.appendChild(el('summary', '', k.about));
                var ul = el('ul', 'journal__list');
                k.facts.forEach(function (f) { ul.appendChild(el('li', '', f)); });
                det.appendChild(ul);
                ks.appendChild(det);
            });
        }
        if (t.recap) {
            var rs = section(j, 'The story so far');
            t.recap.split(/\n{2,}/).forEach(function (p) { rs.appendChild(el('p', 'journal__recap', p)); });
        }
        if ((t.closed || []).length) {
            var done = el('ul', 'journal__list journal__list--done');
            t.closed.slice().reverse().forEach(function (x) { done.appendChild(el('li', '', x.text + (x.how ? ' – ' + x.how : ''))); });
            section(j, 'Settled').appendChild(done);
        }
        if (!j.children.length) {
            j.appendChild(el('p', 'journal__empty', 'Goals, promises and the people you meet will collect here as you play.'));
        }
    }

    window.DM20Table = { refresh: refresh };
    document.addEventListener('visibilitychange', function () { if (!document.hidden) refresh(100); });
    setInterval(function () { if (!document.hidden) load(); }, 20000);
    load();
})();
