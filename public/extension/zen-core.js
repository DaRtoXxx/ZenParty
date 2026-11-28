/*!
 * ZenParty — cœur du client de synchronisation v1.0.0
 * ---------------------------------------------------------------------------
 * Zéro dépendance. Ce fichier est partagé par trois surfaces :
 *   1. le site web        (balise <script src="zen-core.js">)
 *   2. l'extension MV3    (importScripts('zen-core.js') dans background.js)
 *   3. le bookmarklet iOS (inliné au moment de la génération par le serveur)
 *
 * Il expose deux objets :
 *   - ZenPartyClient : client WebSocket (salon, play/pause/seek, chat, horloge)
 *   - ZenVideoSync   : pont entre un client et une balise <video> du DOM
 *
 * Le code reste volontairement en ES5 pour être injecté partout sans build.
 * ---------------------------------------------------------------------------
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    var api = factory();
    root.ZenPartyClient = api.ZenPartyClient;
    root.ZenVideoSync = api.ZenVideoSync;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var GLOBAL = typeof globalThis !== 'undefined' ? globalThis : this;

  /* ------------------------------------------------------------------ *
   *  Utilitaires
   * ------------------------------------------------------------------ */

  function toWs(url) {
    var u = String(url || '').trim();
    if (!u) return '';
    u = u.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://');
    if (!/^wss?:\/\//i.test(u)) u = 'wss://' + u;
    return u.replace(/\/+$/, '');
  }

  function isNum(n) {
    return typeof n === 'number' && isFinite(n);
  }

  function now() {
    return Date.now();
  }

  /** Médiane d'une série de nombres (utilisée pour l'estimation de l'horloge). */
  function median(values) {
    if (!values || !values.length) return 0;
    var sorted = values.slice().sort(function (a, b) { return a - b; });
    var mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  /**
   * Durée exploitable d'une balise <video>.
   * `Infinity` (flux Twitch / YouTube Live) et `NaN` (métadonnées pas encore
   * chargées) renvoient 0 : aucune comparaison ne doit être faite sur ces
   * valeurs, sous peine de bloquer la lecture d'un direct.
   */
  function videoDuration(video) {
    if (!video) return 0;
    var d = Number(video.duration);
    return isFinite(d) && d > 0 ? d : 0;
  }

  /** Mini émetteur d'événements, commun au client et au pont vidéo. */
  function Emitter() {
    this._h = Object.create(null);
  }
  Emitter.prototype.on = function (event, fn) {
    if (!this._h[event]) this._h[event] = [];
    this._h[event].push(fn);
    return this;
  };
  Emitter.prototype.off = function (event, fn) {
    var list = this._h[event];
    if (!list) return this;
    var i = list.indexOf(fn);
    if (i !== -1) list.splice(i, 1);
    return this;
  };
  Emitter.prototype._emit = function (event, a, b) {
    var list = this._h[event];
    if (!list || !list.length) return this;
    for (var i = 0; i < list.length; i++) {
      try {
        list[i](a, b);
      } catch (err) {
        if (GLOBAL.console && GLOBAL.console.error) {
          GLOBAL.console.error('[ZenParty]', err);
        }
      }
    }
    return this;
  };

  /* ------------------------------------------------------------------ *
   *  ZenPartyClient
   * ------------------------------------------------------------------ */

  var DEFAULTS = {
    serverUrl: '',
    room: '',
    name: 'Invité',
    role: 'web',
    pingInterval: 10000,
    reconnect: true,
    maxReconnectDelay: 10000,
    clockSamples: 8
  };

  /** RTT au-delà duquel un pong est considéré comme aberrant (onglet endormi). */
  var MAX_VALID_RTT = 5000;
  /** Décalage d'horloge au-delà duquel on refuse l'échantillon (24 h). */
  var MAX_VALID_OFFSET = 24 * 60 * 60 * 1000;

  /**
   * @param {Object} options
   * @param {string} options.serverUrl  http(s):// ou ws(s):// — normalisé en ws
   * @param {string} options.room       code du salon, ex. "ZEN-402"
   * @param {string} [options.name]     pseudonyme affiché aux autres
   * @param {string} [options.role]     web | extension | bookmarklet
   */
  function ZenPartyClient(options) {
    Emitter.call(this);

    this.opts = {};
    var k;
    for (k in DEFAULTS) {
      if (Object.prototype.hasOwnProperty.call(DEFAULTS, k)) {
        this.opts[k] = DEFAULTS[k];
      }
    }
    if (options) {
      for (k in options) {
        if (Object.prototype.hasOwnProperty.call(options, k)) {
          this.opts[k] = options[k];
        }
      }
    }

    this.serverUrl = toWs(this.opts.serverUrl);
    this.room = String(this.opts.room || '').toUpperCase().trim();
    this.name = String(this.opts.name || 'Invité').slice(0, 24);
    this.role = this.opts.role || 'web';

    this._ws = null;
    this._reconnectTimer = null;
    this._reconnectAttempts = 0;
    this._pingTimer = null;
    this._clockOffset = 0;        // heureServeur - heureClient (ms)
    this._bestRtt = Infinity;
    this._rtt = null;             // dernier aller-retour mesuré (ms)
    this._offsetSamples = [];     // { rtt, offset } — les plus rapides gardés
    this._lastPongAt = 0;
    this._visBound = null;
    this._resumeBound = null;
    this._wasHidden = false;
    this._joined = false;
    this._closedByUser = false;

    this._state = { playing: false, position: 0, baseTime: 0, duration: 0 };
    this._peers = [];
    this._you = null;
    this.status = 'idle';
    this.lastError = null;
  }

  ZenPartyClient.prototype = Object.create(Emitter.prototype);
  ZenPartyClient.prototype.constructor = ZenPartyClient;
  ZenPartyClient.normalizeServerUrl = toWs;
  ZenPartyClient.VERSION = '1.0.0';

  ZenPartyClient.prototype._setStatus = function (status) {
    if (this.status === status) return this;
    this.status = status;
    this._emit('status', status);
    return this;
  };

  ZenPartyClient.prototype._fail = function (message) {
    this.lastError = message;
    this._emit('error', new Error(message));
    return this;
  };

  /** Ouvre la connexion (ou la rouvre après un échec). */
  ZenPartyClient.prototype.connect = function () {
    if (!this.serverUrl) return this._fail('Adresse du serveur manquante.');
    if (!this.room) return this._fail('Code de salon manquant.');
    this._closedByUser = false;
    this._watchVisibility();
    clearTimeout(this._reconnectTimer);
    this._open();
    return this;
  };

  ZenPartyClient.prototype._open = function () {
    var ws = this._ws;
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return this;

    this._joined = false;
    this._setStatus('connecting');

    try {
      ws = new WebSocket(this.serverUrl);
    } catch (err) {
      this._emit('error', new Error('WebSocket indisponible dans ce contexte.'));
      this._scheduleReconnect();
      return this;
    }

    this._ws = ws;
    var self = this;

    ws.onopen = function () {
      if (self._ws !== ws || self._closedByUser) return;
      self._reconnectAttempts = 0;
      self._setStatus('online');
      self._send({
        t: 'hello',
        room: self.room,
        name: self.name,
        role: self.role,
        v: ZenPartyClient.VERSION
      });
      self._startPing();
      self._emit('connected', { serverUrl: self.serverUrl, room: self.room });
    };

    ws.onmessage = function (event) {
      if (self._ws !== ws || self._closedByUser) return;
      self._onMessage(event.data);
    };

    ws.onerror = function () {
      if (self._ws !== ws || self._closedByUser) return;
      if (self.status !== 'online') {
        self._emit('error', new Error('Connexion refusée par le serveur.'));
      }
    };

    ws.onclose = function () {
      if (self._ws !== ws) return;
      self._joined = false;
      var wasOnline = self.status === 'online';
      self._stopPing();
      self._ws = null;
      self._setStatus('offline');
      if (!self._closedByUser) {
        self._emit('disconnected', { wasOnline: wasOnline });
        if (self.opts.reconnect) self._scheduleReconnect();
      }
    };

    return this;
  };

  ZenPartyClient.prototype._scheduleReconnect = function () {
    var attempts = this._reconnectAttempts++;
    var base = Math.min(1000 * Math.pow(2, attempts), this.opts.maxReconnectDelay || 10000);
    var delay = Math.round(base * (0.7 + Math.random() * 0.6));
    var self = this;
    this._emit('reconnecting', { attempt: attempts + 1, delay: delay });
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = setTimeout(function () {
      self._open();
    }, delay);
  };

  ZenPartyClient.prototype._startPing = function () {
    this._stopPing();
    if (!this.opts.pingInterval) return;
    var self = this;
    this._pingTimer = setInterval(function () {
      self._ping();
    }, this.opts.pingInterval);
    // Première mesure immédiate : sans elle, l'horloge du salon reste à zéro
    // pendant tout le premier intervalle et le premier seek arrive décalé.
    this._ping();
    this._watchVisibility();
  };

  ZenPartyClient.prototype._ping = function () {
    this._send({ t: 'ping', c: now() });
  };

  /**
   * Un onglet mis en arrière-plan est gelé par le navigateur : les timers
   * s'arrêtent, puis reviennent avec un Date.now() qui a sauté. Au retour, on
   * remesure l'horloge serveur immédiatement pour éviter un faux décalage.
   */
  // Après une suspension mobile, un socket OPEN peut être mort sans événement close.
  // On renouvelle la connexion et le hello : le serveur renvoie l'état du salon.
  ZenPartyClient.prototype._resume = function () {
    if (this._closedByUser || !this.opts.reconnect) return;
    clearTimeout(this._reconnectTimer);
    var old = this._ws;
    this._ws = null;
    this._joined = false;
    this._stopPing();
    if (old) { try { old.close(); } catch (err) {} }
    this._open();
  };

  ZenPartyClient.prototype._watchVisibility = function () {
    if (this._visBound) return;
    var doc = GLOBAL.document;
    if (!doc || typeof doc.addEventListener !== 'function') return;
    var self = this;
    this._wasHidden = !!doc.hidden;
    this._visBound = function () {
      if (doc.hidden) { self._wasHidden = true; return; }
      if (self._wasHidden) { self._wasHidden = false; self._resume(); }
    };
    this._resumeBound = function (event) {
      if (event && event.type === 'pageshow' && !event.persisted) return;
      if (doc.hidden) return;
      if (event && event.type === 'pageshow') self._wasHidden = false;
      self._resume();
    };
    doc.addEventListener('visibilitychange', this._visBound);
    if (GLOBAL.addEventListener) {
      GLOBAL.addEventListener('pageshow', this._resumeBound);
      GLOBAL.addEventListener('online', this._resumeBound);
    }
  };

  ZenPartyClient.prototype._unwatchVisibility = function () {
    var doc = GLOBAL.document;
    if (this._visBound && doc) doc.removeEventListener('visibilitychange', this._visBound);
    if (this._resumeBound && GLOBAL.removeEventListener) {
      GLOBAL.removeEventListener('pageshow', this._resumeBound);
      GLOBAL.removeEventListener('online', this._resumeBound);
    }
    this._visBound = this._resumeBound = null;
  };

  ZenPartyClient.prototype._stopPing = function () {
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
  };

  ZenPartyClient.prototype._send = function (payload) {
    if (!this._ws || this._ws.readyState !== 1) return false;
    try {
      this._ws.send(JSON.stringify(payload));
      return true;
    } catch (err) {
      return false;
    }
  };

  ZenPartyClient.prototype._onMessage = function (raw) {
    var msg;
    try {
      msg = JSON.parse(raw);
    } catch (err) {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    switch (msg.t) {
      case 'welcome':
        this._joined = true;
        this._you = msg.you || null;
        if (msg.state) this._applyState(msg.state);
        this._peers = Array.isArray(msg.peers) ? msg.peers : [];
        this._emit('peers', this._peers);
        this._emit('state', this.getState());
        this._emit('welcome', msg);
        break;

      case 'media':
        this._emit('media', msg.media);
        break;

      case 'media_error':
        this._emit('media-error', msg.message);
        break;

      case 'state':
        this._applyState(msg);
        this._emit('state', this.getState());
        break;

      case 'peers':
        this._peers = Array.isArray(msg.peers) ? msg.peers : [];
        this._emit('peers', this._peers);
        break;

      case 'presence':
        this._emit('presence', msg);
        break;

      case 'chat':
        this._emit('chat', msg);
        break;

      case 'ack':
        this._emit('ack', msg);
        break;

      case 'pong':
        this._onPong(msg);
        break;

      case 'error':
        this.lastError = msg.message || 'Erreur du serveur.';
        this._emit('server-error', msg);
        break;

      default:
        break;
    }
  };

  ZenPartyClient.prototype._applyState = function (state) {
    if (!state) return;
    var playing = !!state.playing;
    var position = Number(state.position);
    var baseTime = Number(state.baseTime);
    var duration = Number(state.duration);

    this._state = {
      playing: playing,
      position: isNum(position) && position >= 0 ? Math.min(position, 1e8) : 0,
      baseTime: isNum(baseTime) && baseTime > 0 ? baseTime : now(),
      duration: isNum(duration) && duration > 0 ? Math.min(duration, 1e8) : 0
    };
  };

  /**
   * Estimation de l'horloge serveur.
   *
   * Principe NTP simplifié : l'offset estimé pour un aller-retour est
   *   offset = heureServeur - (heureEnvoi + rtt / 2)
   * (le pong est daté au milieu du trajet). Un unique échantillon suffit à
   * décaler toute la synchronisation s'il est mauvais (paquet perdu, onglet
   * gelé, réseau saturé) : on conserve donc les `clockSamples` meilleurs RTT et
   * on retient la médiane de leurs offsets. Un échantillon aberrant — RTT
   * négatif, supérieur à 5 s, ou horodatage incohérent — est simplement jeté.
   */
  ZenPartyClient.prototype._onPong = function (msg) {
    var sent = Number(msg.c);
    var serverNow = Number(msg.s);
    var rtt = now() - sent;

    if (!isNum(rtt) || rtt < 0 || rtt > MAX_VALID_RTT) return;
    if (!isNum(serverNow)) return;

    var offset = serverNow - (sent + rtt / 2);
    if (!isNum(offset) || Math.abs(offset) > MAX_VALID_OFFSET) return;

    this._rtt = rtt;
    this._lastPongAt = now();
    this._bestRtt = Math.min(this._bestRtt, rtt);

    this._offsetSamples.push({ rtt: rtt, offset: offset });
    this._offsetSamples.sort(function (a, b) { return a.rtt - b.rtt; });
    var keep = isNum(this.opts.clockSamples) && this.opts.clockSamples > 0
      ? Math.min(this.opts.clockSamples, 16)
      : 8;
    if (this._offsetSamples.length > keep) this._offsetSamples.length = keep;

    var offsets = [];
    for (var i = 0; i < this._offsetSamples.length; i++) {
      offsets.push(this._offsetSamples[i].offset);
    }
    this._clockOffset = median(offsets);

    this._emit('pong', {
      rtt: rtt,
      offset: this._clockOffset,
      samples: this._offsetSamples.length
    });
  };

  /** Position de lecture courante du salon, corrigée de la latence réseau. */
  ZenPartyClient.prototype.remotePosition = function () {
    var s = this._state;
    if (!s.playing) return s.position;
    var elapsed = (now() + this._clockOffset - s.baseTime) / 1000;
    // Onglet revenu de suspension ou horloge incohérente : on ne renvoie pas
    // une position fantôme de plusieurs heures.
    if (!isNum(elapsed) || elapsed < 0) return s.position;
    if (elapsed > 7 * 24 * 3600) return s.position;
    return s.position + elapsed;
  };

  ZenPartyClient.prototype._resolvePosition = function (position) {
    if (isNum(position) && position >= 0) return Math.min(position, 1e8);
    return Math.max(0, this.remotePosition());
  };

  ZenPartyClient.prototype._optimistic = function (playing, position) {
    this._state = {
      playing: !!playing,
      position: position,
      baseTime: now(),
      duration: this._state.duration
    };
    this._emit('state', this.getState());
  };

  /** Diffuse un état complet (lecture + position) au salon. */
  ZenPartyClient.prototype.play = function (position) {
    var pos = this._resolvePosition(position);
    this._optimistic(true, pos);
    this._send({ t: 'state', playing: true, position: pos, duration: this._state.duration });
    return this;
  };

  ZenPartyClient.prototype.pause = function (position) {
    var pos = this._resolvePosition(position);
    this._optimistic(false, pos);
    this._send({ t: 'state', playing: false, position: pos, duration: this._state.duration });
    return this;
  };

  ZenPartyClient.prototype.seek = function (position) {
    var pos = this._resolvePosition(position);
    this._optimistic(this._state.playing, pos);
    this._send({
      t: 'state',
      playing: this._state.playing,
      position: pos,
      duration: this._state.duration
    });
    return this;
  };

  ZenPartyClient.prototype.toggle = function () {
    return this._state.playing ? this.pause() : this.play();
  };

  ZenPartyClient.prototype.extractMedia = function (url) {
    if (!this.isConnected()) return false;
    return this._send({ t: 'media_extract', url: url });
  };

  ZenPartyClient.prototype.sendChat = function (text) {
    var value = String(text || '').replace(/\s+/g, ' ').trim();
    if (!value) return false;
    if (value.length > 400) value = value.slice(0, 400);
    return this._send({ t: 'chat', text: value });
  };

  ZenPartyClient.prototype.getState = function () {
    return {
      playing: this._state.playing,
      position: this.remotePosition(),
      baseTime: this._state.baseTime,
      duration: this._state.duration
    };
  };

  ZenPartyClient.prototype.getPeers = function () {
    return this._peers.slice();
  };

  /** Identifiant de ce client dans le salon (renvoyé par `welcome`). */
  ZenPartyClient.prototype.getYou = function () {
    return this._you;
  };

  /** Indicateurs de santé de la connexion (affichés dans la popup). */
  ZenPartyClient.prototype.getMetrics = function () {
    return {
      status: this.status,
      rtt: this._rtt,
      clockOffset: Math.round(this._clockOffset),
      samples: this._offsetSamples.length,
      lastPongAt: this._lastPongAt,
      room: this.room,
      serverUrl: this.serverUrl
    };
  };

  ZenPartyClient.prototype.isConnected = function () {
    return this._joined && this.status === 'online' && !!this._ws && this._ws.readyState === 1;
  };

  ZenPartyClient.prototype.disconnect = function () {
    this._closedByUser = true;
    this._joined = false;
    clearTimeout(this._reconnectTimer);
    this._stopPing();
    this._unwatchVisibility();
    if (this._ws) {
      try {
        this._ws.close(1000, 'bye');
      } catch (err) {
        /* ignore */
      }
        this._ws = null;
    }
    this._rtt = null;
    this._offsetSamples = [];
    this._clockOffset = 0;
    this._setStatus('offline');
    this._emit('disconnected', { manual: true });
    return this;
  };

  ZenPartyClient.prototype.dispose = function () {
    return this.disconnect();
  };

  /* ------------------------------------------------------------------ *
   *  ZenVideoSync — pont entre un salon et une balise <video>
   * ------------------------------------------------------------------ */

  var SYNC_INTERVAL = 400;      // ms entre deux vérifications
  var SEEK_THRESHOLD = 1.2;     // s : au-delà, on seek
  var DRIFT_THRESHOLD = 0.18;   // s : au-delà, on ajuste la vitesse
  var LIVE_SEEK_THRESHOLD = 3;  // s : un direct supporte mal les micro-seeks
  var LOCAL_ECHO_MS = 900;      // délai pendant lequel on ignore nos propres événements
  var ECHO_POSITION = 0.45;     // s : un "seeked" en dessous = notre propre seek

  function numOr(value, fallback) {
    return isNum(value) ? value : fallback;
  }

  /**
   * @param {ZenPartyClient} client
   * @param {Object} [options]
   *   - seekThreshold  {number} secondes, défaut 1.2
   *   - driftThreshold {number} secondes, défaut 0.18 (0 = désactivé)
   *   - autoScan       {boolean}  défaut true
   */
  function ZenVideoSync(client, options) {
    Emitter.call(this);
    this.client = client;
    this.opts = options || {};
    this.video = null;
    this.drift = 0;
    this.duration = 0;            // 0 = inconnue (métadonnées, direct)
    this.live = false;            // durée infinie (YouTube Live, Twitch…)
    this.guardUntil = 0;          // on n'applique plus l'état distant…
    this._ignoreLocalUntil = 0;   // …et on ignore les événements locaux echo
    this.running = false;
    this._timer = null;
    this._scanTimer = null;
    this._observer = null;
    this._scanQueued = false;
    this._bound = {
      play: this._onPlay.bind(this),
      pause: this._onPause.bind(this),
      seeked: this._onSeeked.bind(this),
      ended: this._onEnded.bind(this)
    };
    this._onClientState = function () {
      this._emit('state', this.client.getState());
    }.bind(this);
  }

  ZenVideoSync.prototype = Object.create(Emitter.prototype);
  ZenVideoSync.prototype.constructor = ZenVideoSync;

  ZenVideoSync.prototype.start = function () {
    if (this.running) return this;
    this.running = true;

    this._scan();
    var self = this;
    if (this.opts.autoScan !== false) {
      this._scanTimer = setInterval(function () {
        self._scan();
      }, 2500);
    }
    this._timer = setInterval(function () {
      self._tick();
    }, SYNC_INTERVAL);

    if (typeof MutationObserver === 'function') {
      this._observer = new MutationObserver(function (records) {
        for (var i = 0; i < records.length; i++) {
          var nodes = Array.prototype.slice.call(records[i].addedNodes).concat(Array.prototype.slice.call(records[i].removedNodes));
          for (var j = 0; j < nodes.length; j++) {
            var node = nodes[j];
            if (node.nodeType === 1 && (node.matches('video,iframe') || node.shadowRoot || node.querySelector('video,iframe'))) {
              self._queueScan(); return;
            }
          }
        }
      });
      var target = document.documentElement || document.body;
      if (target) {
        this._observer.observe(target, { childList: true, subtree: true });
      }
    }

    this.client.on('state', this._onClientState);
    this._emit('state', this.client.getState());
    return this;
  };

  ZenVideoSync.prototype.stop = function () {
    this.running = false;
    clearInterval(this._timer);
    clearInterval(this._scanTimer);
    if (this._observer) {
      this._observer.disconnect();
      this._observer = null;
    }
    this.client.off('state', this._onClientState);
    this._detach();
    this.duration = 0;
    this.live = false;
    return this;
  };

  /** Regroupe les mutations en un seul scan différé (les SPA en génèrent des centaines). */
  ZenVideoSync.prototype._queueScan = function () {
    if (this._scanQueued || !this.running) return;
    this._scanQueued = true;
    var self = this;
    setTimeout(function () {
      self._scanQueued = false;
      if (self.running) self._scan();
    }, 220);
  };

  /** Met à jour durée / direct à partir de la balise courante. */
  ZenVideoSync.prototype._readVideo = function () {
    var v = this.video;
    if (!v) {
      this.duration = 0;
      this.live = false;
      return;
    }
    var d = Number(v.duration);
    this.duration = isFinite(d) && d > 0 ? d : 0;
    // `Infinity` = flux en direct (YouTube Live, Twitch). Certaines pages
    // exposent une durée énorme mais finie : on les traite pareil.
    this.live = d === Infinity || (isFinite(d) && d > 86400);
  };

  ZenVideoSync.prototype._scan = function () {
    // Shadow DOM ouverts et iframes de même origine seulement. Les accès aux
    // iframes externes sont volontairement ignorés (politique du navigateur).
    var videos = [];
    var roots = [document];
    var visited = [];
    while (roots.length && visited.length < 100) {
      var scope = roots.shift();
      if (!scope || visited.indexOf(scope) !== -1) continue;
      visited.push(scope);
      try {
        var nodes = scope.querySelectorAll('*');
        for (var i = 0; i < nodes.length; i++) {
          var node = nodes[i];
          if (node.localName === 'video') videos.push(node);
          if (node.shadowRoot) roots.push(node.shadowRoot);
          if (node.localName === 'iframe') {
            try { if (node.contentDocument) roots.push(node.contentDocument); } catch (err) {}
          }
        }
      } catch (err) { /* document inaccessible */ }
    }
    if (!videos.length) {
      if (this.video) {
        this._detach();
        this.duration = 0;
        this.live = false;
        this._emit('video', null);
      }
      return;
    }
    var best = null;
    var bestScore = -Infinity;
    for (var j = 0; j < videos.length; j++) {
      var v = videos[j];
      var rect;
      try { rect = v.getBoundingClientRect(); } catch (err) { continue; }
      var visible = rect.width >= 40 && rect.height >= 40;
      // Un lecteur effectivement en lecture prime sur une grande vignette.
      var score = (!v.paused && !v.ended ? 100000000 : 0) +
        (visible ? 1000000 + Math.min(rect.width * rect.height, 999999) : 0) +
        (v.readyState >= 2 ? 10000 : 0) + (v === this.video ? 100 : 0);
      if (score > bestScore) { bestScore = score; best = v; }
    }
    if (!best) best = videos[0];

    if (best !== this.video) {
      this._detach();
      this._attach(best);
      this._emit('video', best);
    }
    this._readVideo();
  };

  ZenVideoSync.prototype._attach = function (video) {
    if (!video) return;
    this.video = video;
    video.addEventListener('play', this._bound.play);
    video.addEventListener('pause', this._bound.pause);
    video.addEventListener('seeked', this._bound.seeked);
    video.addEventListener('ended', this._bound.ended);
    this._readVideo();
  };

  ZenVideoSync.prototype._detach = function () {
    var v = this.video;
    if (!v) return;
    v.removeEventListener('play', this._bound.play);
    v.removeEventListener('pause', this._bound.pause);
    v.removeEventListener('seeked', this._bound.seeked);
    v.removeEventListener('ended', this._bound.ended);
    this.video = null;
    this.drift = 0;
    this.duration = 0;
    this.live = false;
  };

  /** On ne renvoie un événement local que s'il ne vient pas de nous-mêmes. */
  ZenVideoSync.prototype._shouldForward = function () {
    return this.running && this.client.isConnected() && now() >= this._ignoreLocalUntil;
  };

  ZenVideoSync.prototype._onPlay = function () {
    if (!this._shouldForward() || !this.video) return;
    var v = this.video;
    var st = this.client.getState();
    // Le salon lit déjà et la position est bonne : écho de notre propre play().
    if (st.playing && Math.abs(v.currentTime - st.position) < 0.6) return;
    this.client.play(v.currentTime);
    this._emit('local', 'play');
  };

  ZenVideoSync.prototype._onPause = function () {
    if (!this._shouldForward() || !this.video) return;
    var v = this.video;
    if (!this.client.getState().playing) return;
    this.client.pause(v.currentTime);
    this._emit('local', 'pause');
  };

  ZenVideoSync.prototype._onSeeked = function () {
    if (!this._shouldForward() || !this.video) return;
    var v = this.video;
    if (v.seeking) return;
    // Un "seeked" causé par _applySeek() retombe sur la cible : on ne le renvoie pas.
    if (Math.abs(v.currentTime - this.client.getState().position) < ECHO_POSITION) return;
    this.client.seek(v.currentTime);
    this._emit('local', 'seek');
  };

  ZenVideoSync.prototype._onEnded = function () {
    if (!this._shouldForward() || !this.video) return;
    var v = this.video;
    // Sur un direct, "ended" ne porte aucune position de fin exploitable.
    if (this.live) return;
    this.client.pause(this.duration > 0 ? this.duration : v.currentTime);
    this._emit('local', 'ended');
  };

  ZenVideoSync.prototype._safePlay = function (video) {
    var self = this;
    this.guardUntil = now() + 700;
    this._ignoreLocalUntil = now() + LOCAL_ECHO_MS;
    try {
      var p = video.play();
      if (p && typeof p.then === 'function') {
        p.then(null, function () {
          self._emit('needs-gesture');
        });
      }
    } catch (err) {
      this._emit('needs-gesture');
    }
  };

  ZenVideoSync.prototype._applyPause = function (video) {
    this.guardUntil = now() + 700;
    this._ignoreLocalUntil = now() + LOCAL_ECHO_MS;
    try {
      video.pause();
    } catch (err) {
      /* ignore */
    }
  };

  ZenVideoSync.prototype._applySeek = function (video, position) {
    if (!video || !isNum(position) || position < 0) return;
    this.guardUntil = now() + 500;
    this._ignoreLocalUntil = now() + LOCAL_ECHO_MS;
    try {
      video.currentTime = position;
    } catch (err) {
      /* ignore */
    }
  };

  ZenVideoSync.prototype._resetRate = function (video) {
    if (Math.abs(Number(video.playbackRate) - 1) > 0.02) {
      try {
        video.playbackRate = 1;
      } catch (err) {
        /* ignore */
      }
    }
  };

  ZenVideoSync.prototype._tick = function () {
    if (!this.running) return;
    if (!this.video) {
      this._scan();
      return;
    }
    if (!this.client.isConnected()) return;

    var v = this.video;
    if (v.seeking) return; // un seek est déjà en cours
    this._readVideo();

    var st = this.client.getState();
    var target = st.position;
    // Ne jamais viser au-delà de la durée réelle (VOD). Sur un direct,
    // this.duration vaut 0 et aucun clamp n'est appliqué.
    if (this.duration > 0 && target > this.duration) {
      target = Math.max(0, this.duration - 0.1);
    }

    var drift = v.currentTime - target;
    this.drift = drift;
    this._emit('drift', drift, v);

    if (now() < this.guardUntil) return;

    var seekThreshold = this.live
      ? LIVE_SEEK_THRESHOLD
      : numOr(this.opts.seekThreshold, SEEK_THRESHOLD);
    var driftThreshold = this.live
      ? 0
      : numOr(this.opts.driftThreshold, DRIFT_THRESHOLD);

    // Le salon lit, la vidéo est en pause → on relance.
    if (st.playing && v.paused) {
      this._safePlay(v);
      return;
    }

    // Le salon est en pause, la vidéo lit → on stoppe.
    if (!st.playing && !v.paused) {
      this._applyPause(v);
      return;
    }

    // Salon en pause : on reste calé sur la position de référence.
    if (!st.playing) {
      if (Math.abs(drift) > seekThreshold) this._applySeek(v, target);
      return;
    }

    var abs = Math.abs(drift);

    // Direct : on ne touche jamais à la vitesse de lecture (un direct reçue en
    // accéléré décroche immédiatement), on se contente de recaler si besoin.
    if (this.live) {
      if (abs > seekThreshold) this._applySeek(v, target);
      else this._resetRate(v);
      return;
    }

    if (abs > seekThreshold) {
      // Trop loin : un seek franc est plus propre qu'un ralenti.
      this._applySeek(v, target);
      return;
    }

    if (driftThreshold > 0 && abs > driftThreshold) {
      // Proche : on rattrape doucement par la vitesse de lecture.
      var rate = drift > 0 ? 0.94 : 1.06;
      if (Math.abs(v.playbackRate - rate) > 0.02) {
        try {
          v.playbackRate = rate;
        } catch (err) {
          /* ignore */
        }
      }
      return;
    }

    this._resetRate(v);
  };

  /** Force un recalage immédiat sur la position du salon. */
  ZenVideoSync.prototype.resync = function () {
    var v = this.video;
    if (!v) {
      this._emit('no-video');
      return this;
    }
    var st = this.client.getState();
    var position = st.position;
    if (this.duration > 0 && position > this.duration) {
      position = Math.max(0, this.duration - 0.1);
    }
    this._ignoreLocalUntil = now() + LOCAL_ECHO_MS;
    try {
      v.currentTime = position;
    } catch (err) {
      /* ignore */
    }
    if (st.playing) this._safePlay(v);
    this.guardUntil = now() + 800;
    this._emit('resync', position);
    return this;
  };

  return {
    ZenPartyClient: ZenPartyClient,
    ZenVideoSync: ZenVideoSync
  };
});
