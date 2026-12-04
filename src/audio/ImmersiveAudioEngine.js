// ============================================================================
//  ImmersiveAudioEngine — API pública del motor de audio inmersivo Ambisonics.
//
//  Encapsula toda la cadena de Web Audio y expone una superficie mínima e
//  independiente de framework (vanilla / React / Vue / WebXR):
//
//      mediaElement → [source] → rotator → multiplier → decoder → gain ─┬─→ destination
//                                                                       └─→ analyser
//
//  Uso típico:
//      const engine = new ImmersiveAudioEngine({ order: 1 });
//      await engine.attach(audioElement);          // crea contexto + grafo
//      engine.setRotationFromQuaternion(pose.orientation);   // WebXR
//      engine.setRotationFromMatrix4(camera.matrixWorld.elements); // escritorio
//      engine.setZoomByFactor(1.4);
//      engine.setVolume(0.8);
//
//  Fuentes espaciales dinámicas (objetos 3D / anclas AR):
//      engine.bindStemToObject('violin', violinObject3D);  // sigue su matrixWorld
//      engine.setStemPosition(0, 1.2, 0, -2);              // posición mundo fija
//      engine.update();                                    // 1×/frame en el render loop
//
//  Dependencias globales (cargadas por <script> en el navegador):
//      sht      — spherical-harmonic-transform
//      numeric  — numericjs
// ============================================================================

import { HOASTRotator }     from './HOASTRotator.js';
import { HOASTBinDecoder }  from './HOASTBinDecoder.js';
import { HOASTloader }      from './HOASTloader.js';
import { MatrixMultiplier } from './MatrixMultiplier.js';
import { OmnitoneFOADecoder } from './OmnitoneFOADecoder.js';
import { zoomMtx, zoomFactorToIndex, ZOOM_MIN, ZOOM_MAX } from './zoom-matrix.js';
import { threeMatrix4ToAmbiR3, quaternionToMatrix4, mat3MulVec3 } from './ambisonicAxes.js';
import { resolveChannelMap } from './opusChannelMap.js';

export class ImmersiveAudioEngine {

  /**
   * @param {object}  [opts]
   * @param {number}  [opts.order=1]        Orden Ambisonics (1 = FOA).
   * @param {number}  [opts.sampleRate=48000]
   * @param {AudioContext} [opts.audioContext]  Reutiliza un contexto existente.
   * @param {string}  [opts.renderer='omnitone']  Decodificador binaural:
   *        'omnitone' → HRTF real (delante/detrás/elevación). Recomendado.
   *        'hoast'    → cardioides (horizontal, sin HRTF). Fallback.
   * @param {string|null}  [opts.irUrl=null]    Solo modo 'hoast': URL de IRs.
   * @param {Array<{azimuthDeg:number, elevationDeg?:number, name?:string}>} [opts.stems=[]]
   *        Stems por músico que llegan en los canales 4..(4+N-1) del mismo
   *        stream multicanal (un Opus, una línea de tiempo → sync a muestra).
   *        Cada uno se espacializa con un PannerNode HRTF en su azimut y sube
   *        al mirarlo + hacer zoom (spotlight). Sin stems → comportamiento
   *        idéntico al de 4 canales FOA de siempre.
   */
  constructor({ order = 1, sampleRate = 48000, audioContext = null,
                renderer = 'omnitone', irUrl = null, stems = [], channelMap = 'auto' } = {}) {
    this.channelMap = channelMap;   // 'auto' | 'identity' | array srcToOut explícito
    this._chMap = null;             // resuelto en attach(), cuando se sabe el total
    this.order = order;
    this.sampleRate = sampleRate;
    this.irUrl = irUrl;
    this.renderer = renderer;

    this.ctx = audioContext;
    this.ownsContext = !audioContext;

    this.source = null;
    this.rotator = null;       // modo 'hoast'
    this.multiplier = null;    // modo 'hoast' (zoom)
    this.decoder = null;       // HOASTBinDecoder ('hoast') u OmnitoneFOADecoder
    this.gain = null;
    this.analyser = null;

    this._mediaEl = null;
    this._zoomIndex = -1;
    this._lastVolume = 1;
    this._attached = false;
    this._outDelaySec = 0;     // retardo de salida A/V (compensa audio adelantado)
    this._viewR3 = null;       // rotación de cabeza (3x3 ambisónico) para DoA

    // ── Stems / fuentes espaciales (spotlight posicional) ────────────────────
    // Hay DOS geometrías, y confundirlas rompe el spotlight:
    //
    //   · No anclada (360). Colocada por azimut/elevación sobre una esfera
    //     SOLIDARIA A LA CABEZA, igual que la malla del vídeo 360, que el player
    //     recentra en la cabeza cada frame. La dirección cabeza→fuente es su
    //     `dir` tal cual, y su posición mundo se recalcula al moverse la cabeza.
    //     Restarle la posición de la cabeza sería un error: en el Quest (marco
    //     local-floor, cabeza a ~1.6 m) mandaría las fuentes bajo el suelo.
    //
    //   · Anclada (AR). Vive en coordenadas de sala, fijada con setStemPosition()
    //     o vinculada a un Object3D con bindStemToObject(). Ahí sí: la dirección
    //     y la distancia se miden restando la posición de la cabeza, que es lo
    //     que permite acercarse andando a un músico.
    const D2R = Math.PI / 180;
    this._stems = (stems || []).map((s, i) => ({
      az:   (s.azimuthDeg   || 0) * D2R,
      el:   (s.elevationDeg || 0) * D2R,
      name: s.name || ('stem' + i),
      // Los stems no vienen igualados: cada músico se grabó con su micro y su
      // preamplificador. Sin este trim, `maxBoost` sube a todos lo mismo y el
      // que se grabó 6 dB por debajo nunca llega a despegarse del bed, por más
      // que se le mire. Es una propiedad de la TOMA, así que vive en scene.json.
      trimDb: s.gainDb || 0,
      // Half-angle (deg) of the cone that selects this musician by pointing or
      // gazing. Per musician because they are not all the same size in the
      // picture: a drummer spans more of the 360 than a sax. null = the
      // caller's default.
      hitDeg: +s.hitDeg > 0 ? +s.hitDeg : null,
      trim: null,
      gain: null, panner: null, dir: null,
      pos: null,          // posición mundo [x,y,z] (anclada) o derivada de dir
      anchored: false,    // true → coordenadas de sala; false → esfera en la cabeza
      object3d: null,     // fuente vinculada (lee su matrixWorld) o null
    }));
    this._stemRadius  = 1;            // radio de la colocación estática por az/el
    this._listenerPos = [0, 0, 0];    // posición de cabeza en marco mundo (AR)
    this._chSplitter = null;
    this._stemBus    = null;
    this._lookForward = [0, 0, -1];   // frente de cabeza en marco mundo
    this._zoomFactor  = 1;
    // Parámetros del spotlight (ajustables con setSpotlightParams).
    this._restGain  = 0;     // nivel de stem en reposo (0 = solo aparece en zoom)
    this._maxBoost  = 1.5;   // ganancia extra al mirar de lleno con zoom máximo
    this._focusExp  = 4;     // cuán cerrado es el cono de "mirar a" (mayor = más estrecho)
    this._zoomMin   = 1;     // factor de zoom a partir del cual empieza el spotlight
    this._zoomMax   = 2.5;   // factor de zoom que da el boost completo
    this._bedDuck   = 0;     // cuánto se agacha el bed al enfocar (0 = nada, 1 = a cero)
    // Realce del músico enfocado. El spotlight de VR nace del zoom, que en AR no
    // existe: allí la intención se declara sosteniendo la mirada, y quien mide esa
    // permanencia es el player (updateARFocus). Aquí solo se recibe el veredicto
    // —un índice— y se le pone ganancia. Factores, no dB, para multiplicar en el
    // bucle sin convertir; los dB son la unidad de la API pública.
    this._focusIdx   = -1;   // stem enfocado, o -1
    this._spotIdx    = -1;   // stem al que va TODO el spotlight (pinch en VR), o -1
    this._focusBoost = 1;    // factor sobre el enfocado  (1 = sin realce)
    this._focusDuck  = 1;    // factor sobre los demás    (1 = no se les toca)
    this._bedGain   = null;  // GainNode del bed, escrito por el duck (creado en attach)
    this._bedLevel  = null;  // GainNode del bed, estático (setBedLevel)
    this._bedLevelValue = 1; // se guarda aquí para sobrevivir a un attach posterior
    // Atenuación por distancia de cada fuente (ajustable con setSourceParams).
    // Manda en AR, donde uno se acerca andando; en el 360 las fuentes están
    // siempre a _stemRadius de la cabeza y la curva es irrelevante.
    this._distanceModel = 'inverse';
    this._refDistance   = 1;
    this._rolloffFactor = 1;
    this._maxDistance   = 10000;
    this._posSmoothSec  = 0.05;  // rampa al recolocar por red (0 = salto seco)
  }

  // ── Ciclo de vida ────────────────────────────────────────────────────────

  /**
   * Conecta un <audio>/<video> y construye el grafo completo.
   *
   * También acepta un AudioNode ya construido que entregue los 4 (+N) canales:
   * el monitor en vivo del editor le pasa un AudioWorkletNode alimentado con
   * PCM de la mesa, sin <video> de por medio. El nodo trae su propio contexto,
   * que el motor usa y no cierra en dispose(). El resto del grafo es idéntico.
   * @param {HTMLMediaElement|AudioNode} mediaElement
   * @returns {Promise<void>}
   */
  async attach(mediaElement) {
    if (this._attached) throw new Error('ImmersiveAudioEngine: ya está adjunto');

    const isNode = typeof AudioNode !== 'undefined' && mediaElement instanceof AudioNode;
    if (isNode) {
      if (this.ctx && this.ctx !== mediaElement.context)
        throw new Error('ImmersiveAudioEngine: el nodo es de otro AudioContext');
      if (!this.ctx) { this.ctx = mediaElement.context; this.ownsContext = false; }
    }

    if (!this.ctx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new Ctx({ sampleRate: this.sampleRate });
    }
    if (this.ctx.state === 'suspended') await this.ctx.resume();

    this._mediaEl = isNode ? null : mediaElement;
    this.source = isNode ? mediaElement : this.ctx.createMediaElementSource(mediaElement);

    this.gain = this.ctx.createGain();
    this.gain.gain.value = this._lastVolume;
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 64;

    // Con stems, el stream trae 4 (FOA) + N canales. Separamos los 4 primeros
    // para el decoder FOA y dejamos los canales 4..N para las cadenas de stem.
    // Sin stems, el source va directo al decoder (comportamiento de siempre).
    let foaInput = this.source;
    this._chMap = this._resolveChannelMap(4 + this._stems.length);
    if (this._stems.length) {
      const total = 4 + this._stems.length;
      this._chSplitter = this.ctx.createChannelSplitter(total);
      this.source.connect(this._chSplitter);
      const foaMerger = this.ctx.createChannelMerger(4);
      // El canal FOA i del fichero puede salir por otra salida del splitter.
      for (let i = 0; i < 4; i++) this._chSplitter.connect(foaMerger, this._out(i), i);
      foaInput = foaMerger;
    }

    // Renderer 'omnitone' por defecto; si la librería no está, cae a 'hoast'.
    let mode = this.renderer;
    if (mode === 'omnitone' && typeof Omnitone === 'undefined') {
      console.warn('[engine] Omnitone no disponible → fallback a cardioides (hoast)');
      mode = 'hoast';
    }
    this._activeRenderer = mode;

    // Ganancia propia del bed (los 4 canales FOA), antes del maestro. Permite
    // AGACHARLO al enfocar a un músico: el bed lleva la mezcla completa del
    // concierto, con los músicos dentro, así que sin esto el spotlight solo
    // puede sumar el stem encima de su propia copia — suena más fuerte, no más
    // solo, y el total se acerca al recorte. Con el duck, acercarse a alguien
    // aparta el fondo. Ver _updateSpotlight().
    this._bedGain = this.ctx.createGain();
    this._bedGain.gain.value = 1;

    // Nivel del bed, en serie DETRÁS del duck y separado de él a propósito:
    // _updateSpotlight() reescribe _bedGain en cada frame, así que un ajuste
    // manual sobre ese nodo se pierde al frame siguiente. Este otro no lo toca
    // nadie salvo setBedLevel(). Lo usa AR, donde el bed compite con la sala de
    // verdad y sobra volumen, y donde el duck no puede hacer nada porque sin
    // zoom el peso de todos los stems es 0.
    this._bedLevel = this.ctx.createGain();
    this._bedLevel.gain.value = this._bedLevelValue;
    this._bedGain.connect(this._bedLevel);
    this._bedLevel.connect(this.gain);

    if (mode === 'omnitone') {
      // FOA → OmnitoneFOADecoder (binaural HRTF + rotación) → bedGain → bedLevel → gain
      this.decoder = new OmnitoneFOADecoder(this.ctx);
      await this.decoder.initialize();
      foaInput.connect(this.decoder.input);
      this.decoder.output.connect(this._bedGain);
    } else {
      // FOA → rotator → multiplier(zoom) → HOASTBinDecoder → bedGain → bedLevel → gain
      this.rotator    = new HOASTRotator(this.ctx, this.order);
      this.multiplier = new MatrixMultiplier(this.ctx, this.order);
      this.decoder    = new HOASTBinDecoder(this.ctx, this.order);
      foaInput.connect(this.rotator.in);
      this.rotator.out.connect(this.multiplier.in);
      this.multiplier.out.connect(this.decoder.in);
      this.decoder.out.connect(this._bedGain);
      if (this.irUrl) this.loadIRs(this.irUrl);
    }

    // Cadenas de stem: canal 4+i → gain → PannerNode(HRTF) → bus → gain maestro.
    if (this._stems.length) this._buildStems();

    // Reaplica una alineación fijada antes de attach (si la hubo).
    if (this._alignment) this.setAlignment(this._alignment);

    // DelayNode de salida: compensa el desfase A/V residual cuando el audio va
    // ADELANTADO respecto al vídeo (típico si el stitching del 360 retrasa el
    // vídeo y el adelay de captura se quedó corto). Solo puede RETRASAR audio.
    this._outDelay = this.ctx.createDelay(2.0);            // hasta 2 s
    this._outDelay.delayTime.value = this._outDelaySec;
    this.gain.connect(this._outDelay);
    this._outDelay.connect(this.ctx.destination);
    this.gain.connect(this.analyser);   // análisis PRE-delay (no llega a destino)

    this._setupDoA();   // estimador de dirección de llegada (tap del source)

    this._attached = true;
  }

  // Tap al SOURCE (campo en marco del micro) → 4 analizadores de dominio
  // temporal. La rotación de cabeza y la alineación se aplican luego en JS
  // (getDominantDirection), así funciona igual con cualquier renderer.
  // Salida del ChannelSplitter que lleva el canal `src` del fichero.
  _out(src) { return this._chMap ? this._chMap[src] : src; }

  /** srcToOut para un total de canales dado (ver opusChannelMap.js). */
  _resolveChannelMap(total) {
    const map = resolveChannelMap(total, this.channelMap);
    if (map.some((v, i) => v !== i))
      console.info(`[engine] ${total} canales → remapeo Vorbis del decodificador: [${map}]`);
    return map;
  }

  _setupDoA() {
    // El splitter debe tener TODOS los canales: creado con 4 sobre una pista de
    // 7, Web Audio descarta los sobrantes ANTES de partir, y los 4 primeros ya
    // vienen permutados (con 7 canales, la salida 3 trae un stem, no la X).
    const total = 4 + this._stems.length;
    const splitter = this.ctx.createChannelSplitter(total);
    this.source.connect(splitter);
    const analysers = [], bufs = [];
    for (let i = 0; i < 4; i++) {
      const a = this.ctx.createAnalyser();
      a.fftSize = 2048;
      splitter.connect(a, this._out(i));
      analysers.push(a);
      bufs.push(new Float32Array(a.fftSize));
    }
    this._doa = { splitter, analysers, bufs };
  }

  /**
   * Carga las respuestas al impulso binaurales y las inyecta en el decoder.
   * (En el código original esto nunca se invocaba correctamente.)
   * @param {string} url  URL base, p.ej. './hoast360/irs.ogg'
   */
  loadIRs(url) {
    const loader = new HOASTloader(this.ctx, this.order, url, (foaBuffer, hoaBuffer) => {
      this.decoder.updateFilters(foaBuffer, hoaBuffer);
    });
    loader.load();   // ← la llamada que faltaba en el original
    this._irLoader = loader;
  }

  resume() {
    if (this.ctx && this.ctx.state === 'suspended') return this.ctx.resume();
    return Promise.resolve();
  }

  async dispose() {
    try { this.source && this.source.disconnect(); } catch (_) {}
    try { this._bedGain && this._bedGain.disconnect(); } catch (_) {}
    try { this._bedLevel && this._bedLevel.disconnect(); } catch (_) {}
    try { this.gain && this.gain.disconnect(); } catch (_) {}
    if (this.ownsContext && this.ctx) {
      try { await this.ctx.close(); } catch (_) {}
    }
    this._attached = false;
  }

  // ── Rotación del campo sonoro ────────────────────────────────────────────

  /** Orientación de cabeza desde una pose WebXR o THREE.Quaternion {x,y,z,w}. */
  setRotationFromQuaternion(q) {
    this._viewR3 = threeMatrix4ToAmbiR3(quaternionToMatrix4(q));   // para DoA
    if (this.decoder && this._activeRenderer === 'omnitone') {
      this.decoder.setRotationFromQuaternion(q);
    } else if (this.rotator) {
      this.rotator.setRotationFromQuaternion(q);
    }
    this._applyHeadOrientation(quaternionToMatrix4(q));            // stems
  }

  /** Orientación desde THREE.Matrix4.elements (column-major). */
  setRotationFromMatrix4(elements) {
    this._viewR3 = threeMatrix4ToAmbiR3(elements);                 // para DoA
    if (this.decoder && this._activeRenderer === 'omnitone') {
      this.decoder.setRotationFromMatrix4(elements);
    } else if (this.rotator) {
      this.rotator.setRotationFromThreeMatrix4(elements);
    }
    this._applyHeadOrientation(elements);                          // stems
  }

  // Stems: el AudioListener (PannerNode HRTF) sigue la misma cabeza que Omnitone,
  // y el frente de cabeza alimenta el cálculo del spotlight. Three.js, WebXR y
  // Web Audio comparten convención (frente = −Z, arriba = +Y), así que las
  // columnas de la matriz mundo se usan tal cual.
  _applyHeadOrientation(e) {
    if (!this._stems.length) return;
    const fwd = [-e[8], -e[9], -e[10]];   // −Z mundo = hacia donde miras
    const up  = [ e[4],  e[5],  e[6]];    // +Y mundo
    this._lookForward = fwd;
    const L = this.ctx.listener;
    if (L.forwardX) {
      L.forwardX.value = fwd[0]; L.forwardY.value = fwd[1]; L.forwardZ.value = fwd[2];
      L.upX.value = up[0]; L.upY.value = up[1]; L.upZ.value = up[2];
    } else if (L.setOrientation) {
      L.setOrientation(fwd[0], fwd[1], fwd[2], up[0], up[1], up[2]);
    }
    // Posición de la cabeza (traslación de la matriz mundo). En 360 puro es el
    // origen; en AR la cabeza se mueve por la sala y las fuentes ancladas deben
    // espacializarse relativas a ella.
    const px = e[12] || 0, py = e[13] || 0, pz = e[14] || 0;
    this._listenerPos = [px, py, pz];
    if (L.positionX) {
      L.positionX.value = px; L.positionY.value = py; L.positionZ.value = pz;
    } else if (L.setPosition) {
      L.setPosition(px, py, pz);
    }
    this._reseatStaticStems();   // la esfera del 360 viaja con la cabeza
    this._updateSpotlight();
  }

  /**
   * Alineación fija audio↔vídeo (independiente del giro de cabeza).
   *
   * Gira SOLO el campo sonoro ambisónico (el bed), no los stems: corrige que el
   * micro no apuntase al mismo sitio que la cámara al grabar. Es una propiedad
   * de la TOMA, no del player, así que vive en scene.json → `alignment`.
   *
   * Para medirlo sin oído: coge un instrumento con stem propio, estima su
   * dirección de llegada en el bed (vector de intensidad I = <W·X, W·Y, W·Z> en
   * los frames donde ese instrumento domina) y réstale el azimut al que se ve en
   * la imagen. En la toma de ejemplo salen ~180° con dos instrumentos distintos.
   *
   * @param {object}  [opts]
   * @param {number}  [opts.yawOffsetDeg=0]  Giro del campo sonoro, en grados.
   * @param {boolean} [opts.mirror=false]    Espejo izquierda/derecha.
   */
  setAlignment({ yawOffsetDeg = 0, mirror = false } = {}) {
    this._alignment = { yawOffsetDeg, mirror };
    const rad = yawOffsetDeg * Math.PI / 180;
    if (this.rotator) {                       // modo 'hoast'
      this.rotator.yawOffset = rad;
      this.rotator.mirrorY = !!mirror;
    }
    if (this.decoder && this._activeRenderer === 'omnitone') {
      this.decoder.yawOffset = rad;
      this.decoder.mirror = !!mirror;
    }
  }

  // ── Zoom acústico ────────────────────────────────────────────────────────

  /** @param {number} factor  Factor de zoom (1 = sin zoom … 2.5 = máximo). */
  setZoomByFactor(factor) {
    this._zoomFactor = factor;
    if (this.multiplier) {                     // zoom acústico ambisónico (hoast)
      const idx = zoomFactorToIndex(factor);
      if (idx !== this._zoomIndex) {
        this.multiplier.updateMtx(zoomMtx[idx]);
        this._zoomIndex = idx;
      }
    }
    this._updateSpotlight();                   // spotlight de stems (cualquier modo)
  }

  /**
   * Zoom normalizado 0..1 para el spotlight, cuando el zoom NO viene del FOV de
   * la cámara (p.ej. en WebXR, donde se controla con el joystick). 0 = sin
   * boost, 1 = boost completo. Se mapea al rango [zoomMin, zoomMax] interno.
   */
  setZoomNormalized(t) {
    t = Math.min(1, Math.max(0, Number(t) || 0));
    this._zoomFactor = this._zoomMin + t * (this._zoomMax - this._zoomMin);
    this._updateSpotlight();
  }

  /**
   * The current zoom on the same 0..1 scale as setZoomNormalized(), whichever
   * way it was set. Lets the desktop player (FOV → setZoomByFactor) report the
   * same range as VR (joystick → setZoomNormalized).
   */
  getZoomNormalized() {
    const span = this._zoomMax - this._zoomMin;
    if (!(span > 0)) return 0;
    return Math.min(1, Math.max(0, ((this._zoomFactor ?? this._zoomMin) - this._zoomMin) / span));
  }

  // ── Stems por músico (spotlight posicional) ───────────────────────────────

  /**
   * Construye una cadena por stem: canal (4+i) del splitter → gain → PannerNode
   * HRTF en el azimut/elevación del músico → bus de stems → gain maestro.
   * Radio 1 (sin atenuación por distancia): el nivel lo controla el spotlight.
   */
  _buildStems() {
    this._stemBus = this.ctx.createGain();
    this._stemBus.connect(this.gain);
    this._stems.forEach((s, i) => {
      const ch = 4 + i;
      // Dirección mundo del músico (frente = −Z, izquierda = −X, arriba = +Y).
      const ce = Math.cos(s.el), se = Math.sin(s.el);
      const dir = [-ce * Math.sin(s.az), se, -ce * Math.cos(s.az)];
      s.dir = dir;
      // Posición inicial: la fijada de antemano (setStemPosition/bind antes de
      // attach) si está anclada; si no, sobre la esfera centrada en la cabeza.
      if (!s.anchored) s.pos = this._staticPos(s);

      // Trim fijo de la toma → gain del spotlight → panner. Separados a propósito:
      // el spotlight escribe su gain sin saber nada del desequilibrio de niveles.
      const t = this.ctx.createGain();
      t.gain.value = Math.pow(10, s.trimDb / 20);

      const g = this.ctx.createGain();
      g.gain.value = this._restGain;

      const p = this.ctx.createPanner();
      p.panningModel  = 'HRTF';
      p.distanceModel = this._distanceModel;   // atenuación por distancia (manda en AR)
      p.refDistance   = this._refDistance;
      p.rolloffFactor = this._rolloffFactor;
      p.maxDistance   = this._maxDistance;

      this._chSplitter.connect(t, this._out(ch), 0);   // canal 4+i (mono) → trim
      t.connect(g);
      g.connect(p);
      p.connect(this._stemBus);
      s.trim = t; s.gain = g; s.panner = p;
      this._setPannerPos(s, s.pos);          // coloca el panner en su posición
    });
  }

  // Posición mundo de una fuente NO anclada: su dirección az/el, a _stemRadius,
  // desde donde esté la cabeza. Así el PannerNode la sitúa siempre a la misma
  // distancia y en el mismo rumbo relativo, como la esfera del 360.
  _staticPos(s) {
    const lp = this._listenerPos, R = this._stemRadius;
    return [lp[0] + s.dir[0] * R, lp[1] + s.dir[1] * R, lp[2] + s.dir[2] * R];
  }

  // Recoloca las no ancladas tras mover la cabeza (las ancladas no se tocan).
  _reseatStaticStems() {
    for (const s of this._stems) {
      if (s.anchored || !s.panner || !s.dir) continue;
      s.pos = this._staticPos(s);
      this._setPannerPos(s, s.pos);
    }
  }

  // ── Fuentes espaciales dinámicas (posición fija o ancla AR) ────────────────

  // Resuelve el índice de stem a partir de un índice numérico o de su nombre.
  _stemIndex(ref) {
    if (typeof ref === 'number') return ref;
    return this._stems.findIndex(s => s.name === ref);
  }

  // Extrae una posición mundo [x,y,z] de: un Object3D (matrixWorld de Three.js),
  // un array [x,y,z], un {x,y,z} o un {position:{x,y,z}}. null si no puede.
  _extractPos(src) {
    if (!src) return null;
    if (Array.isArray(src)) return [src[0], src[1], src[2]];
    if (src.matrixWorld && src.matrixWorld.elements) {
      const e = src.matrixWorld.elements;
      return [e[12], e[13], e[14]];
    }
    if (typeof src.x === 'number') return [src.x, src.y, src.z];
    if (src.position && typeof src.position.x === 'number')
      return [src.position.x, src.position.y, src.position.z];
    return null;
  }

  // Coloca el PannerNode de un stem en una posición mundo.
  /**
   * Coloca el panner. `smoothSec > 0` interpola en vez de saltar.
   *
   * El salto instantáneo vale para lo que se recalcula cada frame (la esfera
   * solidaria a la cabeza, un Object3D vinculado): ahí ya hay continuidad. Pero
   * una posición que llega por red a 10–20 Hz sí salta, y un PannerNode movido a
   * saltos produce zipper noise. Con `setTargetAtTime` la posición persigue el
   * objetivo con una constante de tiempo del orden del intervalo de llegada.
   */
  _setPannerPos(s, pos, smoothSec = 0) {
    if (!s || !s.panner || !pos) return;
    const p = s.panner;
    if (p.positionX) {
      if (smoothSec > 0 && this.ctx && p.positionX.setTargetAtTime) {
        const now = this.ctx.currentTime;
        p.positionX.setTargetAtTime(pos[0], now, smoothSec);
        p.positionY.setTargetAtTime(pos[1], now, smoothSec);
        p.positionZ.setTargetAtTime(pos[2], now, smoothSec);
      } else {
        p.positionX.value = pos[0]; p.positionY.value = pos[1]; p.positionZ.value = pos[2];
      }
    } else if (p.setPosition) {
      p.setPosition(pos[0], pos[1], pos[2]);   // API heredada: sin rampa posible
    }
  }

  /**
   * Curva de atenuación por distancia de las fuentes y suavizado de sus saltos
   * de posición. Relevante sobre todo en AR, donde el volumen de cada músico lo
   * decide el acercarse andando y no el zoom.
   *
   * @param {object}  [o]
   * @param {string}  [o.distanceModel]  'inverse' | 'linear' | 'exponential'
   * @param {number}  [o.refDistance]    distancia a la que la fuente suena a 1
   * @param {number}  [o.rolloffFactor]  cuán rápido cae al alejarse (1 = natural)
   * @param {number}  [o.maxDistance]    distancia a partir de la cual no cae más
   * @param {number}  [o.smoothSec]      constante de tiempo al recolocar (0 = salto)
   */
  setSourceParams({ distanceModel, refDistance, rolloffFactor, maxDistance, smoothSec } = {}) {
    if (distanceModel  != null) this._distanceModel = distanceModel;
    if (refDistance    != null) this._refDistance   = refDistance;
    if (rolloffFactor  != null) this._rolloffFactor = rolloffFactor;
    if (maxDistance    != null) this._maxDistance   = maxDistance;
    if (smoothSec      != null) this._posSmoothSec  = Math.max(0, smoothSec);
    this._applySourceParams();
  }

  getSourceParams() {
    return { distanceModel: this._distanceModel, refDistance: this._refDistance,
             rolloffFactor: this._rolloffFactor, maxDistance: this._maxDistance,
             smoothSec: this._posSmoothSec };
  }

  // Vuelca la curva de atenuación sobre los panners ya creados.
  _applySourceParams() {
    for (const s of this._stems) {
      if (!s.panner) continue;
      s.panner.distanceModel  = this._distanceModel;
      s.panner.refDistance    = this._refDistance;
      s.panner.rolloffFactor  = this._rolloffFactor;
      s.panner.maxDistance    = this._maxDistance;
    }
  }

  /**
   * Fija la posición mundo de una fuente (stem). La fuente deja de seguir
   * cualquier Object3D vinculado previamente.
   * @param {number|string} ref  Índice (0..N-1) o nombre del stem.
   * @param {number|number[]|{x,y,z}} x  X, o un [x,y,z] / {x,y,z}.
   * @param {number} [y]
   * @param {number} [z]
   */
  setStemPosition(ref, x, y, z) {
    const s = this._stems[this._stemIndex(ref)];
    if (!s) return;
    const pos = (typeof x === 'number') ? [x, y, z] : this._extractPos(x);
    if (!pos) return;
    s.object3d = null;        // posición explícita → desvincula del Object3D
    s.anchored = true;        // coordenadas de sala: distancia y rumbo vs. cabeza
    s.pos = pos;
    // Punto de entrada de las posiciones externas (tracking por cámaras, etc.):
    // llegan a decenas de Hz como mucho, así que se interpolan.
    this._setPannerPos(s, pos, this._posSmoothSec);
    this._updateSpotlight();
  }

  /**
   * Vincula una fuente (stem) a un Object3D (p.ej. un ancla AR de Three.js). A
   * partir de update() la posición del panner sigue su matrixWorld cada frame.
   * @param {number|string} ref  Índice o nombre del stem.
   * @param {object} object3d    Object3D con matrixWorld (o array/{x,y,z}).
   */
  bindStemToObject(ref, object3d) {
    const s = this._stems[this._stemIndex(ref)];
    if (!s) return;
    s.object3d = object3d || null;
    s.anchored = !!s.object3d;
    if (s.object3d) {
      const pos = this._extractPos(s.object3d);
      if (pos) { s.pos = pos; this._setPannerPos(s, pos); }
    }
  }

  /** Desvincula la fuente de su Object3D (conserva la última posición conocida). */
  // Suelta el ancla: la fuente vuelve a la esfera solidaria a la cabeza (az/el),
  // que es lo que procede al salir de AR y recuperar el 360.
  unbindStem(ref) {
    const s = this._stems[this._stemIndex(ref)];
    if (!s) return;
    s.object3d = null;
    s.anchored = false;
    // Suavizado: el salto de la sala a la esfera de la cabeza puede sonar a clic.
    if (s.dir && s.panner) { s.pos = this._staticPos(s); this._setPannerPos(s, s.pos, this._posSmoothSec); }
    this._updateSpotlight();
  }

  /** Radio de la colocación estática por azimut/elevación (por defecto 1). */
  setStemRadius(r) { this._stemRadius = Number(r) || 1; }

  /** Nº de fuentes/stems espaciales activas. */
  get stemCount() { return this._stems.length; }
  /** Name of stem i (the musician), or null. */
  stemName(i) { return this._stems[i] ? this._stems[i].name ?? null : null; }

  /**
   * Refresca las posiciones de las fuentes vinculadas a un Object3D y recalcula
   * el spotlight. Llamar una vez por frame desde el bucle de render cuando se
   * usan fuentes ancladas (AR). Sin fuentes vinculadas no hace trabajo extra.
   */
  update() {
    if (!this._stems.length) return;
    let moved = false;
    for (const s of this._stems) {
      if (!s.object3d) continue;
      const pos = this._extractPos(s.object3d);
      if (!pos) continue;
      s.pos = pos;
      this._setPannerPos(s, pos);
      moved = true;
    }
    if (moved) this._updateSpotlight();
  }

  // Reparte ganancia a cada stem según mirada (alineación con su dirección) y
  // zoom. En reposo (sin zoom) → _restGain; mirando de lleno con zoom máximo →
  // _restGain + _maxBoost. Suavizado para no chasquear.
  _updateSpotlight() {
    if (!this._stems.length || !this.ctx) return;
    const f = this._lookForward, lp = this._listenerPos;
    const lo = this._zoomMin, hi = this._zoomMax;
    // hi === lo (p.ej. ambos recortados a ZOOM_MAX) daría NaN y dejaría todos
    // los stems mudos: en ese caso el spotlight es un interruptor.
    const zN = hi - lo > 1e-6
      ? Math.min(1, Math.max(0, (this._zoomFactor - lo) / (hi - lo)))
      : (this._zoomFactor >= hi ? 1 : 0);
    const now = this.ctx.currentTime;
    let maxW = 0;                       // peso del stem más enfocado → duck del bed
    for (const s of this._stems) {
      if (!s.gain) continue;
      // Dirección actual cabeza→fuente (normalizada). En las NO ancladas es su
      // `dir`: la esfera va con la cabeza, así que restarle _listenerPos metería
      // el error de la altura de ojos (en VR, ~1.6 m ⇒ el frente cae 58° bajo el
      // horizonte y nada llega nunca al umbral de foco). Las ancladas sí se
      // miden contra la cabeza, que es lo que da acercarse andando en AR.
      let dx, dy, dz;
      if (s.anchored) {
        if (!s.pos) continue;
        dx = s.pos[0] - lp[0]; dy = s.pos[1] - lp[1]; dz = s.pos[2] - lp[2];
        const len = Math.hypot(dx, dy, dz) || 1;
        dx /= len; dy /= len; dz /= len;
      } else {
        if (!s.dir) continue;
        [dx, dy, dz] = s.dir;                         // ya unitario
      }
      const dot = dx * f[0] + dy * f[1] + dz * f[2];
      // A chosen stem (setSpotlightStem) takes the whole spotlight wherever the
      // head turns; the rest stay at rest.
      const aim = this._spotIdx >= 0 ? (s === this._stems[this._spotIdx] ? 1 : 0)
                                     : Math.max(0, dot);   // 1 = mirándola de frente
      const focus = Math.pow(aim, this._focusExp);
      s._weight = focus * zN;                         // 0..1: cuán "enfocada" está
      if (s._weight > maxW) maxW = s._weight;
      // Realce por foco sostenido, EN CIMA del spotlight en vez de en su lugar:
      // en AR el zoom es 0 y el peso también, así que sin esto no habría nada que
      // multiplicar, y en VR los dos criterios apuntan al mismo músico y se suman.
      // Sin foco (idx -1) los dos factores valen 1 y esto es la fórmula de antes.
      let target = this._restGain + s._weight * this._maxBoost;
      if (this._focusIdx >= 0)
        target *= (s === this._stems[this._focusIdx]) ? this._focusBoost : this._focusDuck;
      s.gain.gain.setTargetAtTime(target, now, 0.08);
    }

    // Un foco declarado agacha el bed tanto como lo haría un stem mirado de lleno:
    // en AR maxW es 0 (no hay zoom) y el duck configurado no llegaría a actuar
    // nunca. Con bedDuck a 0, que es lo de fábrica, esto no cambia nada.
    if (this._focusIdx >= 0) maxW = 1;

    // Duck del bed, gobernado por el peso del stem MÁS enfocado, no por el zoom
    // a secas: acercarse sin mirar a nadie no debe apartar el fondo. Misma rampa
    // que los stems, así que fondo y solista se cruzan sin escalones. Se escribe
    // siempre (con bedDuck=0 el objetivo es 1), o al desactivar el duck en
    // caliente el bed se quedaría agachado para siempre.
    if (this._bedGain)
      this._bedGain.gain.setTargetAtTime(1 - this._bedDuck * maxW, now, 0.08);
  }

  /**
   * Índice del stem actualmente más enfocado (mirada × zoom), o -1 si ninguno
   * supera el umbral. Reutiliza el peso del spotlight, así que sirve para
   * disparar el close-up del músico al que miras (Caso B) con el mismo criterio
   * que el realce de audio.
   * @param {number} [minWeight=0.2]
   * @returns {number}
   */
  getFocusedStem(minWeight = 0.2) {
    let bi = -1, bw = minWeight;
    for (let i = 0; i < this._stems.length; i++) {
      const w = this._stems[i]._weight || 0;
      if (w > bw) { bw = w; bi = i; }
    }
    return bi;
  }

  /**
   * Stem al que se está MIRANDO, al margen del zoom.
   *
   * `getFocusedStem` vale para VR porque allí el peso es puntería × zoom, y el
   * zoom es la declaración de intención del espectador. En AR no hay zoom —vale
   * 0 siempre—, así que aquel peso es 0 para todos y no hay foco posible. Aquí
   * el único dato es la mirada, medida sobre la geometría real: las fuentes
   * ancladas se miden contra la cabeza, así que al andar por la sala el ángulo
   * cambia solo, sin ponderar nada a mano.
   *
   * A igualdad de ángulo gana el más cercano. Dos músicos en la misma línea de
   * visión son indistinguibles desde la pose de cabeza, y a 6 m un cono de 12°
   * abarca 1,3 m —varios músicos caben dentro— mientras que a 2 m abarca 42 cm:
   * cuanto más lejos, más gente comparte cono, y el de delante es el que tapa al
   * de detrás y el que suena más fuerte.
   *
   * No decide nada por sí solo: quien mira un instante mira a todo. El tiempo de
   * permanencia y la histéresis los pone quien llama (ver updateARFocus en el
   * player), que es donde vive esa política.
   *
   * @param {object} [o]
   * @param {number} [o.coneDeg=12]  Semiángulo del cono de mirada.
   * @param {number} [o.tieAim=0.01] Diferencia de coseno bajo la cual dos
   *                                 fuentes se consideran igual de centradas.
   * @returns {number} índice de stem, o -1 si ninguno cae en el cono
   */
  getGazedStem({ coneDeg = 12, tieAim = 0.01 } = {}) {
    if (!this._lookForward) return -1;
    return this.getStemAlong(this._listenerPos, this._lookForward, { coneDeg, tieAim });
  }

  /**
   * Stem along an arbitrary ray: getGazedStem with the ray given instead of the
   * head's. The player uses it for a finger pointing at a musician (the ray from
   * the eye through the fingertip), where the head may be looking elsewhere.
   *
   * Anchored stems are measured from `origin`, so where the ray starts matters.
   * Head-locked ones (the 360) are directions at infinity as far as the eye can
   * tell, so only `dir` counts for them: a ray starting a hand's length away
   * from the head still points at the same spot of the sphere.
   *
   * @param {number[]} origin  [x,y,z] in world (the XR reference space)
   * @param {number[]} dir     [x,y,z] unit vector in world
   * @param {object} [o]       same options as getGazedStem, plus perStem (use each stem's hitDeg)
   * @returns {number} stem index, or -1 if none falls inside the cone
   */
  getStemAlong(origin, dir, { coneDeg = 12, tieAim = 0.01, perStem = false } = {}) {
    if (!this._stems.length || !origin || !dir) return -1;
    const f = dir, lp = origin;
    const minAim = Math.cos(coneDeg * Math.PI / 180);
    let bi = -1, bAim = -1, bDist = Infinity;
    for (let i = 0; i < this._stems.length; i++) {
      const s = this._stems[i];
      let dx, dy, dz, dist;
      if (s.anchored) {
        if (!s.pos) continue;
        dx = s.pos[0] - lp[0]; dy = s.pos[1] - lp[1]; dz = s.pos[2] - lp[2];
        dist = Math.hypot(dx, dy, dz) || 1;
        dx /= dist; dy /= dist; dz /= dist;
      } else {
        if (!s.dir) continue;
        [dx, dy, dz] = s.dir;              // ya unitario, a _stemRadius
        dist = this._stemRadius;           // igual para todas: el desempate no entra
      }
      const aim = dx * f[0] + dy * f[1] + dz * f[2];
      // perStem: the pointer honours each musician's own cone (hitDeg). The
      // gaze focus keeps its enter/keep pair, whose hysteresis a single
      // per-musician angle would erase.
      if (aim < ((perStem && s.hitDeg) ? Math.cos(s.hitDeg * Math.PI / 180) : minAim)) continue;
      if (bi < 0 || aim > bAim + tieAim || (Math.abs(aim - bAim) <= tieAim && dist < bDist)) {
        bi = i; bAim = aim; bDist = dist;
      }
    }
    return bi;
  }

  /**
   * World direction of stem `i` as placed on the 360 sphere (front = −Z, left =
   * −X, up = +Y), or null. The player zooms the sphere along it when a musician
   * is pointed at, so the zoom goes to them and not wherever the head turns.
   */
  getStemDirection(i) {
    const s = this._stems[i];
    return s && s.dir ? s.dir : null;
  }

  /** Selection half-angle of stem `i` in degrees, or null for the default. */
  getStemHitDeg(i) {
    const s = this._stems[i];
    return s ? s.hitDeg : null;
  }

  setStemHitDeg(i, deg) {
    const s = this._stems[i];
    if (s) s.hitDeg = +deg > 0 ? +deg : null;
  }

  /**
   * Move stem `i` on the 360 sphere, live: its direction (what pointing and
   * gazing test against) and, unless it is anchored in the room, its panner.
   * The player's calibration marks drag musicians with this.
   */
  setStemAngles(i, azimuthDeg, elevationDeg) {
    const s = this._stems[i];
    if (!s) return;
    s.az = azimuthDeg * Math.PI / 180; s.el = elevationDeg * Math.PI / 180;
    const ce = Math.cos(s.el), se = Math.sin(s.el);
    s.dir = [-ce * Math.sin(s.az), se, -ce * Math.cos(s.az)];
    if (!s.anchored && s.panner) { s.pos = this._staticPos(s); this._setPannerPos(s, s.pos); }
  }

  /**
   * Declara qué músico está enfocado, para realzarlo. Quien decide es el player:
   * el motor sabe hacia dónde mira la cabeza (getGazedStem), pero no cuánto rato
   * lleva mirando, y sin esa permanencia el realce iría y vendría con cada temblor
   * de cuello. Ver updateARFocus en el player, que es donde vive esa política.
   *
   * Es idempotente y barato: solo hace trabajo cuando el foco cambia de verdad,
   * y entonces arranca la rampa en el acto en vez de esperar al siguiente
   * update(), que es justo el instante que se oye.
   *
   * @param {number} i  índice de stem, o -1 para soltar el foco
   */
  setFocusedStem(i) {
    const idx = (typeof i === 'number' && i >= 0 && i < this._stems.length) ? i : -1;
    if (idx === this._focusIdx) return;
    this._focusIdx = idx;
    this._updateSpotlight();
  }

  /**
   * Gives the zoom spotlight to stem `i` regardless of where the head looks
   * (the VR pinch: "this one"), or back to the gaze with -1. The zoom amount
   * still comes from setZoomNormalized. Idempotent.
   * @param {number} i  stem index, or -1
   */
  setSpotlightStem(i) {
    const idx = (typeof i === 'number' && i >= 0 && i < this._stems.length) ? i : -1;
    if (idx === this._spotIdx) return;
    this._spotIdx = idx;
    this._updateSpotlight();
  }

  /** Stem enfocado ahora mismo, o -1. */
  getFocusedStemIndex() { return this._focusIdx; }

  /**
   * Cuánto se realza al músico enfocado, en dB.
   *
   * @param {object} [o]
   * @param {number} [o.boostDb]  sube el enfocado (0 = sin realce)
   * @param {number} [o.duckDb]   baja a los demás; se da en dB de atenuación,
   *                              positivo hacia abajo (0 = no se les toca)
   *
   * Los dos hacen contraste, pero no suenan igual: `boostDb` acerca al músico,
   * `duckDb` aparta a los otros. Subir solo el boost llega antes al techo de la
   * mezcla —seis stems ya suenan a la vez— así que para un contraste fuerte sale
   * mejor repartirlo entre los dos que pedirle 12 dB al boost.
   */
  setFocusParams({ boostDb, duckDb } = {}) {
    if (boostDb != null) this._focusBoost = Math.pow(10, Number(boostDb) / 20);
    if (duckDb  != null) this._focusDuck  = Math.pow(10, -Math.abs(Number(duckDb)) / 20);
    this._updateSpotlight();
  }

  /** Parámetros de realce por foco, en dB (para guardar/restaurar). */
  getFocusParams() {
    return { boostDb: 20 * Math.log10(this._focusBoost),
             duckDb: -20 * Math.log10(this._focusDuck) };
  }

  /**
   * Ajusta el comportamiento del spotlight.
   * @param {object} [o]
   * @param {number} [o.restGain]  Nivel de stem en reposo (0 = solo en zoom).
   * @param {number} [o.maxBoost]  Ganancia extra al mirar de lleno con zoom máx.
   * @param {number} [o.focusExp]  Cierre del cono de enfoque (mayor = más estrecho).
   * @param {number} [o.zoomMin]   Factor de zoom a partir del cual empieza el boost.
   * @param {number} [o.zoomMax]   Factor de zoom que da el boost completo.
   *
   * zoomMin/zoomMax van en la MISMA unidad que setZoomByFactor: el factor de
   * zoom, que solo existe entre ZOOM_MIN y ZOOM_MAX (lo que cubre la tabla de
   * matrices ambisónicas). Pedir un zoomMax de 3.6 no hace el boost más
   * agresivo: lo hace inalcanzable, porque el zoom del escritorio llega a 2.5 y
   * el spotlight se queda a medias para siempre. Se recorta y se avisa.
   */
  setSpotlightParams({ restGain, maxBoost, focusExp, zoomMin, zoomMax, bedDuck } = {}) {
    const clampZoom = (v, what) => {
      const c = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, v));
      if (c !== v) console.warn(`[audio] spotlight.${what}=${v} fuera de [${ZOOM_MIN}, ${ZOOM_MAX}] → ${c}`);
      return c;
    };
    if (restGain != null) this._restGain = restGain;
    if (maxBoost != null) this._maxBoost = maxBoost;
    if (focusExp != null) this._focusExp = focusExp;
    if (zoomMin  != null) this._zoomMin  = clampZoom(zoomMin, 'zoomMin');
    if (zoomMax  != null) this._zoomMax  = clampZoom(zoomMax, 'zoomMax');
    if (bedDuck  != null) this._bedDuck  = Math.min(1, Math.max(0, bedDuck));
    this._updateSpotlight();
  }

  /**
   * Nivel del bed, multiplicando al duck. 1 = como se grabó, 0 = mudo. Pensado
   * para AR, donde la mezcla completa del concierto compite con la sala real y
   * conviene dejarla de fondo sin tocar el nivel de cada músico.
   * @param {number} v  0..1
   */
  setBedLevel(v) {
    this._bedLevelValue = Math.min(1, Math.max(0, Number(v) || 0));
    if (this._bedLevel)
      this._bedLevel.gain.setTargetAtTime(this._bedLevelValue, this.ctx.currentTime, 0.08);
  }

  /** Nivel del bed (para guardar/restaurar, p.ej. al entrar/salir de AR). */
  getBedLevel() { return this._bedLevelValue; }

  /**
   * Trim de un stem, en dB. Iguala niveles de grabación dispares: el spotlight
   * sube a todos por igual, así que un músico grabado 6 dB por debajo del resto
   * no se despega del bed por mucho que se le mire. Se ajusta en vivo desde la
   * consola y su sitio definitivo es scene.json → `stems[i].gainDb`.
   * @param {number|string} which  índice o nombre del stem
   * @param {number} dB
   */
  setStemGainDb(which, dB) {
    const i = typeof which === 'number' ? which : this._stems.findIndex(s => s.name === which);
    const s = this._stems[i];
    if (!s) throw new Error(`stem desconocido: ${which}`);
    s.trimDb = dB;
    if (s.trim) s.trim.gain.setTargetAtTime(Math.pow(10, dB / 20), this.ctx.currentTime, 0.05);
  }

  /**
   * Estado instantáneo del spotlight: qué zoom ve, qué peso tiene cada stem y
   * qué ganancia ha alcanzado de verdad el GainNode. Sirve para ver por qué un
   * stem no sube — si el peso es 0 el problema es la mirada o el zoom; si el
   * peso sube y la ganancia no, el problema está en la cadena de audio.
   */
  getSpotlightState() {
    const lo = this._zoomMin, hi = this._zoomMax;
    const zN = hi - lo > 1e-6
      ? Math.min(1, Math.max(0, (this._zoomFactor - lo) / (hi - lo)))
      : (this._zoomFactor >= hi ? 1 : 0);
    const f = this._lookForward, lp = this._listenerPos;
    // Azimut/elevación de la mirada en la misma convención que scene.json: apunta
    // a un músico en la imagen y lee aquí el azimut que hay que escribirle.
    const D = 180 / Math.PI;
    return {
      zoomFactor: this._zoomFactor, zoomMin: lo, zoomMax: hi, zN,
      // Con qué músico está el realce y cuánto pesa. Un stem que no sube mirándolo
      // en AR es esto o el dwell del player: aquí se ve de cuál de los dos se trata.
      focusIdx: this._focusIdx,
      focusName: this._focusIdx >= 0 ? this._stems[this._focusIdx].name : null,
      ...this.getFocusParams(),
      gazeAzimuthDeg: Math.atan2(-f[0], -f[2]) * D,
      gazeElevationDeg: Math.asin(Math.max(-1, Math.min(1, f[1]))) * D,
      // El duck y el nivel están en serie: lo que se oye es el producto. Se dan
      // los dos, o un bed bajo en AR parecería un duck enganchado.
      bedGain: this._bedGain ? this._bedGain.gain.value : null,
      bedLevel: this._bedLevelValue,
      // El ángulo total no dice DÓNDE fallas. Separado en azimut y elevación sí:
      // 42° repartidos como (6°, 42°) es que estás mirando al suelo, no que el
      // azimut del músico esté mal escrito.
      stems: this._stems.map(s => {
        let d = s.dir;
        if (s.anchored && s.pos) {
          const v = [s.pos[0] - lp[0], s.pos[1] - lp[1], s.pos[2] - lp[2]];
          const n = Math.hypot(...v) || 1;
          d = v.map(x => x / n);
        }
        const dot = d ? d[0] * f[0] + d[1] * f[1] + d[2] * f[2] : 0;
        const az = d ? Math.atan2(-d[0], -d[2]) * D : 0;
        const el = d ? Math.asin(Math.max(-1, Math.min(1, d[1]))) * D : 0;
        const gz = Math.atan2(-f[0], -f[2]) * D;
        const ge = Math.asin(Math.max(-1, Math.min(1, f[1]))) * D;
        let dAz = gz - az; while (dAz > 180) dAz -= 360; while (dAz <= -180) dAz += 360;
        return {
          name: s.name, anchored: !!s.anchored,
          azimuthDeg: az, elevationDeg: el,
          dAzDeg: dAz, dElDeg: ge - el,
          angleDeg: Math.acos(Math.max(-1, Math.min(1, dot))) * D,   // mirada ↔ músico
          weight: s._weight || 0,
          trimDb: s.trimDb,
          gain: s.gain ? s.gain.gain.value : null,
        };
      }),
    };
  }

  /** Parámetros actuales del spotlight (para guardar/restaurar, p.ej. al entrar/salir de AR). */
  getSpotlightParams() {
    return { restGain: this._restGain, maxBoost: this._maxBoost,
             focusExp: this._focusExp, zoomMin: this._zoomMin, zoomMax: this._zoomMax,
             bedDuck: this._bedDuck };
  }

  // ── Volumen ──────────────────────────────────────────────────────────────

  setVolume(v) {
    v = Number(v);
    if (this.gain) this.gain.gain.value = v;
    if (v > 0) this._lastVolume = v;
  }

  /** @returns {boolean} nuevo estado de mute */
  toggleMute() {
    if (!this.gain) return false;
    const muted = this.gain.gain.value === 0;
    this.gain.gain.value = muted ? this._lastVolume : 0;
    return !muted;
  }

  // Retardo de salida en ms (compensación A/V). Solo retrasa audio; 0..2000.
  //   window.engine.setOutputDelay(900)   // ajústalo en vivo desde consola
  setOutputDelay(ms) {
    this._outDelaySec = Math.max(0, Math.min(2, (+ms || 0) / 1000));
    if (this._outDelay) this._outDelay.delayTime.value = this._outDelaySec;
    return this._outDelaySec * 1000;
  }
  get outputDelayMs() { return (this._outDelaySec || 0) * 1000; }

  // ── Acceso para visualización ────────────────────────────────────────────

  get audioContext() { return this.ctx; }
  get gainNode()     { return this.gain; }

  /** Rellena `array` (Uint8Array) con los datos de frecuencia del analizador. */
  getFrequencyData(array) {
    if (this.analyser) this.analyser.getByteFrequencyData(array);
  }

  /**
   * Dirección de llegada del sonido dominante, en el marco de cabeza (tras la
   * rotación y la alineación). Vector intensidad acústica FOA: I = W·[X,Y,Z].
   * @returns {{az:number, el:number, conf:number}|null}
   *   az  azimut en rad (0 = al frente / donde miras, + = izquierda)
   *   el  elevación en rad (+ = arriba)
   *   conf 0..1 (cuán direccional es; ~1 onda plana, ~0 difuso/silencio)
   */
  getDominantDirection() {
    if (!this._doa) return null;
    const { analysers, bufs } = this._doa;
    for (let i = 0; i < 4; i++) analysers[i].getFloatTimeDomainData(bufs[i]);
    const W = bufs[0], Y = bufs[1], Z = bufs[2], X = bufs[3];  // ACN/SN3D (marco micro)
    let ix = 0, iy = 0, iz = 0, e = 0;
    const N = W.length;
    for (let n = 0; n < N; n++) {
      ix += W[n] * X[n];
      iy += W[n] * Y[n];
      iz += W[n] * Z[n];
      e  += W[n] * W[n] + X[n] * X[n] + Y[n] * Y[n] + Z[n] * Z[n];
    }
    const mag = Math.hypot(ix, iy, iz);
    const conf = Math.min(1, mag / (0.5 * e + 1e-9));

    // Llevar el vector del marco del micro al marco de cabeza:
    // alineación (espejo + offset azimut) y luego la rotación de cabeza.
    let v = [ix, iy, iz];
    const al = this._alignment;
    if (al) {
      if (al.mirror) v[1] = -v[1];
      if (al.yawOffsetDeg) {
        const p = al.yawOffsetDeg * Math.PI / 180, c = Math.cos(p), s = Math.sin(p);
        const nx = c * v[0] - s * v[1], ny = s * v[0] + c * v[1];
        v[0] = nx; v[1] = ny;
      }
    }
    if (this._viewR3) v = mat3MulVec3(this._viewR3, v);

    return {
      az: Math.atan2(v[1], v[0]),
      el: Math.atan2(v[2], Math.hypot(v[0], v[1])),
      conf,
    };
  }
}
