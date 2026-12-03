#!/usr/bin/env bash
# ============================================================================
#  stream.sh — Empaqueta / transmite por DASH el vídeo 360º + audio ambisónico
#  en UN ÚNICO manifest. El audio es UNA pista Opus multicanal:
#       4 canales FOA Ambisonics  [+ N stems mono por músico]
#  Un solo stream multicanal → sincronía a muestra (un decoder, un reloj), que
#  es lo que el player espera para el spotlight posicional por músico.
#
#  Uso:
#     ./stream.sh vod      # empaqueta una vez a VOD  → encoded/manifest.mpd
#     ./stream.sh live     # simula directo en bucle (low-latency, ventana móvil)
#
#  Variables de entorno (opcionales):
#     STEMS="a.mp3;b.mp3"  Lista de stems por músico separada por ';' (mono o
#                          estéreo; los estéreo se bajan a mono). Llegan en los
#                          canales 4..(4+N-1) del stream, en ESTE orden. El player
#                          los coloca con ?stems=az1,az2,… en el MISMO orden. Sin
#                          STEMS → solo los 4 canales FOA de siempre.
#     FORMAT=fuma     Convención del WAV ambisónico de entrada:
#                       fuma  → B-format clásico (WXYZ, W a −3 dB)  [POR DEFECTO]
#                       ambix → ya está en ACN/SN3D (no se toca)
#                     El decoder del player espera ACN/SN3D: con 'fuma' se
#                     reordena WXYZ→WYZX y se reescala W (×√2).
#     CODEC=vp9       Códec de vídeo:  vp9 (webm)  |  h264 (mp4)
#     SCALE=          Escala de vídeo, p.ej. "2560:1280" (recomendado vp9+live)
#     VIDEO=media/video.mp4
#     AUDIO=media/ambisonic_bformat.wav
#     OUT=encoded
#     SEG=2           Duración de segmento (s)
#     VBITRATE=6000k  Bitrate de vídeo
#     ABITRATE=       Bitrate de audio (por defecto 160k, o 160k+64k·Nstems)
#
#  Ejemplo con los 6 stems del proyecto (batería, guitarra, teclado, vientos):
#     STEMS="media/DR - stem - sync.mp3;media/GT - stem - sync.mp3;\
#media/KEY - stem - sync.mp3;media/SAX - stem - sync.mp3;\
#media/TBONE - stem - sync.mp3;media/TPT - stem - sync.mp3" \
#       ./stream.sh live
#
#  Después: arranca el server (node server.js) y en el player abre:
#     https://<host>:60000/index.html?src=<manifest>&stems=-50,-30,-10,10,30,50
# ============================================================================
set -euo pipefail

MODE="${1:-vod}"

VIDEO="${VIDEO:-media/video.mp4}"
AUDIO="${AUDIO:-media/ambisonic_bformat.wav}"
OUT="${OUT:-encoded}"
SEG="${SEG:-2}"
VBITRATE="${VBITRATE:-6000k}"
SCALE="${SCALE:-}"
FORMAT="${FORMAT:-fuma}"
CODEC="${CODEC:-vp9}"

# ── Captura LIVE (USB/UDP). Si CAPTURE=1, los inputs salen de dispositivos o de
#    red en vez de archivos. El X32 entrega TODO el audio por UN solo dispositivo
#    multicanal; el FOA va en 4 canales (FOA_CH) y cada stem en 1 canal (STEM_CH).
#      VIDEO_SRC=usb|udp   VIDEO_DEVICE=/dev/video0  VIDEO_INFORMAT=mjpeg
#      VIDEO_SIZE=3840x1920  VIDEO_FR=30  VIDEO_URL=udp://0.0.0.0:5001
#      AUDIO_SRC=usb|udp   AUDIO_DEVICE=hw:X32  AUDIO_CHANNELS=32
#      AUDIO_URL=udp://0.0.0.0:5002
#      AUDIO_CODEC=pcm_s32le  sample format to open ALSA with. Empty (default) =
#                          ask the device with arecord: S32_LE for the X32/UAC2
#                          desks, S16_LE for a USB headset or webcam mic.
#                          AUDIO_CHANNELS is clamped to what the device opens with.
#      FOA_CH="0,1,2,3"    canales del FOA dentro del device/stream (orden W,X,Y,Z)
#      FOA_AFORMAT=0|1     1 → matriz A→B del Rode NT-SF1 antes de FORMAT
#      BED_GAIN_DB=0       ganancia (dB) de los 4 canales del lecho FOA, igual en todos
#      STEM_CH="4,5,6,7"   canal de cada stem (mismo orden que la escena)
#
#  Publicación a S3 (opcional, vía upload-s3.sh):
#      S3_BUCKET=s3://bucket/prefijo   live → sube en background; vod → al final
#      S3_REGION=eu-west-1             región AWS (opcional)
#      S3_INTERVAL=1                   segundos entre pasadas de subida (live)
#
#  Códec recomendado para live 4K: CODEC=h264_nvenc (GPU NVIDIA, ~2.6× a 4K).
#  El audio Opus multicanal sale siempre en WebM (Quest ✓); el vídeo H.264 en MP4.
CAPTURE="${CAPTURE:-0}"
VIDEO_SRC="${VIDEO_SRC:-usb}"
VIDEO_DEVICE="${VIDEO_DEVICE:-/dev/video0}"
VIDEO_INFORMAT="${VIDEO_INFORMAT:-}"
VIDEO_SIZE="${VIDEO_SIZE:-}"
VIDEO_FR="${VIDEO_FR:-30}"
VIDEO_URL="${VIDEO_URL:-}"
AUDIO_SRC="${AUDIO_SRC:-usb}"
AUDIO_DEVICE="${AUDIO_DEVICE:-hw:0}"
AUDIO_CHANNELS="${AUDIO_CHANNELS:-32}"
AUDIO_URL="${AUDIO_URL:-}"
# Desfase A/V en la entrada (ms): el stitching de la Insta360 retrasa el vídeo,
# así que el audio llega adelantado. AUDIO_DELAY>0 retrasa el audio para alinear.
AUDIO_DELAY="${AUDIO_DELAY:-0}"
FOA_CH="${FOA_CH:-0,1,2,3}"
FOA_AFORMAT="${FOA_AFORMAT:-0}"
STEM_CH="${STEM_CH:-}"

# ── Stems: lista separada por ';' (los ficheros del proyecto llevan espacios) ─
#  Cada entrada se recorta de espacios sobrantes. Orden = orden de canales 4..N.
STEMS="${STEMS:-}"
STEM_ARR=()
if [[ -n "$STEMS" ]]; then
  IFS=';' read -r -a _raw <<< "$STEMS"
  for s in "${_raw[@]}"; do
    s="${s#"${s%%[![:space:]]*}"}"   # ltrim
    s="${s%"${s##*[![:space:]]}"}"   # rtrim
    [[ -n "$s" ]] && STEM_ARR+=("$s")
  done
fi
NSTEMS=${#STEM_ARR[@]}

# ── Canales (modo captura): FOA_CH y STEM_CH son listas de índices ','-separadas.
FOA_CH_ARR=(); STEM_CH_ARR=()
if [[ "$CAPTURE" == "1" ]]; then
  IFS=',' read -r -a FOA_CH_ARR <<< "$FOA_CH"
  [[ -n "$STEM_CH" ]] && IFS=',' read -r -a STEM_CH_ARR <<< "$STEM_CH"
  NSTEMS=${#STEM_CH_ARR[@]}
  (( ${#FOA_CH_ARR[@]} == 4 )) || { echo "FOA_CH debe tener 4 canales (tiene ${#FOA_CH_ARR[@]}): '$FOA_CH'"; exit 1; }  # Ask the ALSA device what it really takes, instead of guessing. The X32 and
  # other UAC2 desks only open as S32_LE with all their channels; a USB headset
  # or webcam mic only as S16_LE mono. Forcing either one breaks the other
  # ("cannot set sample format ... Invalid argument"). AUDIO_CODEC still wins.
  if [[ "$AUDIO_SRC" == "usb" && -n "$AUDIO_DEVICE" ]] && command -v arecord >/dev/null; then
    hwp=$(timeout 3 arecord -D "$AUDIO_DEVICE" --dump-hw-params -d 1 /dev/null 2>&1 || true)
    fmts=$(sed -n 's/^FORMAT: *//p' <<< "$hwp")
    chs=$(sed -n 's/^CHANNELS: *//p' <<< "$hwp" | tr -d '[]')
    if [[ -z "${AUDIO_CODEC:-}" && -n "$fmts" ]]; then
      for f in S32_LE S16_LE S24_LE; do
        [[ " $fmts " == *" $f "* ]] && { AUDIO_CODEC="pcm_$(tr 'A-Z' 'a-z' <<< "${f/_/}")"; break; }
      done
      echo "  ALSA device : $AUDIO_DEVICE takes [$fmts] → $AUDIO_CODEC"
    fi
    if [[ -n "$chs" ]]; then
      read -r chmin chmax <<< "$chs"; chmax="${chmax:-$chmin}"
      if (( AUDIO_CHANNELS < chmin || AUDIO_CHANNELS > chmax )); then
        want=$AUDIO_CHANNELS
        (( AUDIO_CHANNELS > chmax )) && AUDIO_CHANNELS=$chmax || AUDIO_CHANNELS=$chmin
        echo "  ALSA device : asked for $want channel(s), the device opens with $( [[ $chmin == "$chmax" ]] && echo "$chmin" || echo "$chmin..$chmax") → using $AUDIO_CHANNELS"
      fi
    fi
    [[ -z "$fmts" ]] && echo "  ALSA device : could not query $AUDIO_DEVICE (busy?); opening as ${AUDIO_CODEC:-pcm_s32le}, ${AUDIO_CHANNELS} ch"
  fi
  # A mono/stereo device has no B-format: ffmpeg's pan feeds the channels it lacks
  # with silence, so channel 0 lands on W (omni, no direction). Say it, so a flat
  # sound field reads as expected and not as a bug.
  if [[ "$AUDIO_SRC" == "usb" && "$AUDIO_CHANNELS" =~ ^[0-9]+$ ]] && (( AUDIO_CHANNELS < 4 )); then
    echo "  NOTE: the audio device has $AUDIO_CHANNELS channel(s), not an ambisonic mic:"
    echo "        FOA channels beyond $((AUDIO_CHANNELS-1)) are silent → heard as omni, no direction."
  fi
fi

# ── Close-ups (Caso B): vídeos "de cerca" por músico, empaquetados como pistas
#  de vídeo EXTRA en el MISMO manifest (un AdaptationSet por close-up). Misma
#  timeline que el 360 y el audio → al cambiar de pista en el player la sincronía
#  está garantizada. Lista ';'-separada, en el orden de los stems que lo tienen.
#     CLOSEUPS="media/sax_cu.mp4;media/tpt_cu.mp4"   (solo modo archivo, no captura)
#     CLOSEUP_SCALE=1280:720     escala de cada close-up (vacío = original)
#     CLOSEUP_VBITRATE=2500k     bitrate de vídeo de cada close-up
#
#  Un close-up también puede RECORTARSE del propio 360, sin vídeo aparte:
#     crop:AZ:EL:HFOV   azimut/elevación del músico (convenio de scene.json) y
#                       ancho del encuadre en grados. Sale una vista plana exacta
#                       (v360 → flat) de los mismos fotogramas ya decodificados:
#                       ni se vuelve a abrir el equirect ni hay nada que alinear.
#                       Funciona también en captura (LIVE), a diferencia de los
#                       ficheros. El player lo coloca ENCIMA de la esfera, en el
#                       sitio exacto del que sale (closeups.json junto al manifest).
#     CLOSEUP_NAMES="DR;KEY"       nombre del músico de cada entrada de CLOSEUPS
#                       (mismo orden). Va a closeups.json, junto al manifest, y
#                       con él el player sabe qué pista es de quién sin depender
#                       del orden (en LIVE solo quedan los recortes).
#  Or come from a LIVE CAMERA of its own (a webcam, a second UVC camera, or a
#  network feed), opened by the same ffmpeg as the 360: one process, one clock.
#     cam:DEV[,size=WxH][,fmt=mjpeg][,fps=N][,delay=MS]
#                       DEV = /dev/videoN (v4l2) or a URL (udp://, srt://, rtsp://).
#                       size/fmt/fps are asked of the v4l2 device (fps defaults
#                       to the 360's, and the track is always re-timed to it so
#                       keyframes land on segment boundaries).
#                       delay = ms the close-up is held back to match the 360,
#                       which arrives later (stitching): ≈220 ms for the X4/X5.
#                       Works in LIVE (capture or file loop); not in vod.
#     CROP_INTERP=lanc|line|cube   interpolación de v360 (vod lanc, captura line)
#     CROP_SHARPEN=0.5             cas tras el recorte (0 = sin enfoque)
CLOSEUPS="${CLOSEUPS:-}"
CLOSEUP_SCALE="${CLOSEUP_SCALE:-1280:720}"
CLOSEUP_VBITRATE="${CLOSEUP_VBITRATE:-2500k}"
CROP_SHARPEN="${CROP_SHARPEN:-0.5}"
CLOSE_ARR=(); CLOSE_NAME=()
_rawn=(); [[ -n "${CLOSEUP_NAMES:-}" ]] && IFS=';' read -r -a _rawn <<< "$CLOSEUP_NAMES"
if [[ -n "$CLOSEUPS" ]]; then
  IFS=';' read -r -a _rawc <<< "$CLOSEUPS"
  _ci=-1
  for c in "${_rawc[@]}"; do
    ((_ci++)) || true
    c="${c#"${c%%[![:space:]]*}"}"   # ltrim
    c="${c%"${c##*[![:space:]]}"}"   # rtrim
    [[ -z "$c" ]] && continue
    # Un close-up NO puede ser el propio 360: ffmpeg abriría y decodificaría el
    # equirect entero una vez más por cada stem (con tres: 1000% de CPU y NVENC
    # ocioso), y el player mostraría la escena completa como "primer plano".
    if [[ "$c" == "$VIDEO" ]]; then
      echo "  WARNING: close-up '$c' es el propio vídeo 360 → ignorado."
      continue
    fi
    CLOSE_ARR+=("$c"); CLOSE_NAME+=("${_rawn[_ci]:-}")
  done
fi
# Each mode drops only what it cannot use, and nothing else:
#   · LIVE capture: no files to open → crops of the 360 and live cameras stay.
#   · vod: a live camera would never end → files and crops stay.
# (One condition for both, as 7f71ce0 had it, dropped vod's files as well,
# with the LIVE warning, on a vod run.)
if [[ "$CAPTURE" == "1" || "$MODE" == "vod" ]]; then
  _keep=(); _keepn=()
  for ((k=0; k<${#CLOSE_ARR[@]}; k++)); do
    c="${CLOSE_ARR[k]}"
    if [[ "$c" == cam:* && "$MODE" == "vod" ]]; then
      echo "  WARNING: close-up '$c' is a live camera; vod cannot record one → ignored."
    elif [[ "$CAPTURE" == "1" && "$c" != crop:* && "$c" != cam:* ]]; then
      echo "  WARNING: close-up '$c' is a file; LIVE capture takes only crops (crop:) and cameras (cam:) → ignored."
    else
      _keep+=("$c"); _keepn+=("${CLOSE_NAME[k]}")
    fi
  done
  CLOSE_ARR=("${_keep[@]}"); CLOSE_NAME=("${_keepn[@]}")
fi
# Options of a cam: entry → globals CAM_DEV CAM_SIZE CAM_FMT CAM_FPS CAM_DELAY.
parse_cam() {
  local spec="${1#cam:}" kv
  IFS=',' read -r -a _cp <<< "$spec"
  CAM_DEV="${_cp[0]}"; CAM_SIZE=""; CAM_FMT=""; CAM_FPS=""; CAM_DELAY=0
  for kv in "${_cp[@]:1}"; do
    case "$kv" in
      size=*)  CAM_SIZE="${kv#size=}" ;;
      fmt=*)   CAM_FMT="${kv#fmt=}" ;;
      fps=*)   CAM_FPS="${kv#fps=}" ;;
      delay=*) CAM_DELAY="${kv#delay=}" ;;
      *) echo "Unknown option '$kv' in close-up '$1' (size= fmt= fps= delay=)"; exit 1 ;;
    esac
  done
  [[ "$CAM_DELAY" =~ ^-?[0-9]+$ ]] || { echo "delay= must be whole ms in '$1'"; exit 1; }
}
NCLOSE=${#CLOSE_ARR[@]}
if [[ "$CAPTURE" == "1" ]]; then CROP_INTERP="${CROP_INTERP:-line}"; else CROP_INTERP="${CROP_INTERP:-lanc}"; fi

ABITRATE="${ABITRATE:-$(( 160 + 64 * NSTEMS ))k}"

FPS=24                       # media/video.mp4 → 24 fps (captura: VIDEO_FR)
[[ "$CAPTURE" == "1" ]] && FPS="$VIDEO_FR"
GOP=$(( SEG * FPS ))         # keyframe en cada frontera de segmento

# ── Comprobaciones ──────────────────────────────────────────────────────────
command -v ffmpeg >/dev/null || { echo "ffmpeg no encontrado"; exit 1; }
if [[ "$CAPTURE" != "1" ]]; then
  [[ -f "$VIDEO" ]] || { echo "No existe el vídeo: $VIDEO"; exit 1; }
  [[ -f "$AUDIO" ]] || { echo "No existe el audio: $AUDIO"; exit 1; }
  for s in "${STEM_ARR[@]}"; do
    [[ -f "$s" ]] || { echo "No existe el stem: $s"; exit 1; }
  done
  for c in "${CLOSE_ARR[@]}"; do
    [[ "$c" == crop:* || "$c" == cam:* ]] && continue
    [[ -f "$c" ]] || { echo "No existe el close-up: $c"; exit 1; }
  done
fi
for c in "${CLOSE_ARR[@]}"; do
  [[ "$c" == cam:* ]] || continue
  parse_cam "$c"
  [[ "$CAM_DEV" == *://* || -e "$CAM_DEV" ]] || { echo "No such camera for close-up '$c': $CAM_DEV"; exit 1; }
  if [[ "$CAPTURE" == "1" && "$VIDEO_SRC" == "usb" && "$CAM_DEV" == "$VIDEO_DEVICE" ]]; then
    echo "Close-up '$c' is the 360's own camera ($VIDEO_DEVICE): v4l2 has one reader per device."; exit 1
  fi
done

mkdir -p "$OUT"
# Pizarra limpia en cada arranque: fuera segmentos, inits, manifest y .tmp de la
# pasada anterior, para que un pipeline nuevo nunca mezcle restos.
rm -f "$OUT"/*.webm "$OUT"/*.mp4 "$OUT"/*.m4s "$OUT"/*.mpd "$OUT"/*.tmp "$OUT"/closeups.json 2>/dev/null || true

# ── Cadena de filtros de vídeo: escala opcional + 8-bit/420 para NVENC ───────
#  NVENC H.264 necesita entrada 8-bit 4:2:0; un origen 10-bit/HEVC falla sin esto.
#  En captura USB el feed ya es 8-bit, pero lo forzamos por robustez.
VF_CHAIN=""
[[ -n "$SCALE" ]] && VF_CHAIN="scale=${SCALE}:flags=bicubic"
[[ "$CODEC" == "h264_nvenc" ]] && VF_CHAIN="${VF_CHAIN:+$VF_CHAIN,}format=yuv420p"
VF=()
[[ -n "$VF_CHAIN" ]] && VF=(-vf "$VF_CHAIN")

# Filtro de los close-ups (escala propia, normalmente menor que el 360).
CLOSEUP_VF_CHAIN=""
[[ -n "$CLOSEUP_SCALE" ]] && CLOSEUP_VF_CHAIN="scale=${CLOSEUP_SCALE}:flags=bicubic"
[[ "$CODEC" == "h264_nvenc" ]] && CLOSEUP_VF_CHAIN="${CLOSEUP_VF_CHAIN:+$CLOSEUP_VF_CHAIN,}format=yuv420p"

# ── Conversión FuMa→ACN/SN3D del lecho FOA (4 canales) ──────────────────────
#  FuMa [W,X,Y,Z] (W a −3 dB) → AmbiX [√2·W, Y, Z, X] (SN3D).
case "$FORMAT" in
  fuma)  FOA_FILTER="pan=4.0|c0=1.41421356*c0|c1=c2|c2=c3|c3=c1" ;;
  ambix) FOA_FILTER="anull" ;;
  *) echo "FORMAT desconocido: '$FORMAT' (usa 'fuma' o 'ambix')"; exit 1 ;;
esac

# Ganancia del lecho (dB), la MISMA en los 4 canales: subirlos por igual no mueve
# la dirección del campo, y W/X/Y/Z conservan su relación. Cero = no se toca.
# Va dentro de FOA_FILTER para que valga igual en archivo, USB y UDP.
BED_GAIN_DB="${BED_GAIN_DB:-0}"
[[ "$BED_GAIN_DB" =~ ^-?[0-9]+(\.[0-9]+)?$ ]] || { echo "BED_GAIN_DB debe ser un número en dB (es '$BED_GAIN_DB')"; exit 1; }
BED_VOL=""
if awk -v g="$BED_GAIN_DB" 'BEGIN{exit !(g+0 != 0)}'; then
  BED_VOL="volume=${BED_GAIN_DB}dB"
  if [[ "$FOA_FILTER" == "anull" ]]; then FOA_FILTER="$BED_VOL"; else FOA_FILTER+=",$BED_VOL"; fi
fi

# ── Rode NT-SF1 A→B matrix (4-capsule A-format → FuMa WXYZ B-format) ─────────
#  Capsules (default order):  c0=FLU  c1=FRD  c2=BLD  c3=BRU
#    W = FLU+FRD+BLD+BRU   X = FLU+FRD−BLD−BRU
#    Y = FLU−FRD+BLD−BRU   Z = FLU−FRD−BLD+BRU      (×0.5 to avoid clipping)
#  Output is FuMa → then goes through the fuma→AmbiX conversion above.
#  WARNING: coefficients depend on the actual capsule orientation. If the
#  soundfield sounds rotated/flipped, reorder c0..c3 or flip the signs here.
A2B_FILTER="pan=4.0|c0=0.5*c0+0.5*c1+0.5*c2+0.5*c3|c1=0.5*c0+0.5*c1-0.5*c2-0.5*c3|c2=0.5*c0-0.5*c1+0.5*c2-0.5*c3|c3=0.5*c0-0.5*c1-0.5*c2+0.5*c3"

# ── Audio: Opus AMBISÓNICO/multicanal (canales discretos) ───────────────────
#  mapping_family 255 → sin coupling estéreo; -ar 48000 porque Opus es 48 kHz.
AUDIO_ENC=(-c:a libopus -mapping_family 255 -b:a "$ABITRATE" -ar 48000)

# ── Vídeo según códec. El contenedor se decide por stream (dash_segment_type
#    auto): VP9→webm/webm; H.264→mp4(vídeo)+webm(audio Opus). Esto último es lo
#    que la Quest necesita (reproduce H.264 y Opus multicanal en WebM, pero NO
#    Opus en MP4 ni HEVC).
case "$CODEC" in
  vp9)
    SEGTYPE="webm"
    VID_COMMON=(-c:v libvpx-vp9 -pix_fmt yuv420p
                -row-mt 1 -tile-columns 2 -frame-parallel 1
                -g "$GOP" -keyint_min "$GOP")
    VID_VOD=(-deadline good -cpu-used 2)
    VID_LIVE=(-deadline realtime -cpu-used 8)
    ;;
  h264)
    SEGTYPE="mp4(v)+webm(a)"
    VID_COMMON=(-c:v libx264 -pix_fmt yuv420p
                -g "$GOP" -keyint_min "$GOP")
    VID_VOD=(-preset veryfast)
    VID_LIVE=(-preset ultrafast -tune zerolatency)
    ;;
  h264_nvenc)
    # Encode H.264 por GPU NVIDIA (NVENC). ~2.6× tiempo real a 4K, indep. del
    # contenido. pix_fmt forzado en VF (format=yuv420p). Live: low-latency CBR.
    SEGTYPE="mp4(v)+webm(a) · NVENC"
    VID_COMMON=(-c:v h264_nvenc -g "$GOP" -keyint_min "$GOP")
    # VOD: calidad constante (-cq 21) PERO con techo. Sin -maxrate, -cq manda y
    # el -b:v de VBITRATE es solo orientativo: un 360 4K con 20000k pedidos salía
    # a ~31 Mbps, y bajar segmentos tan gordos tira frames en la Quest (medido
    # con ?arperf=1: casi todos los frames perdidos caen durante una descarga).
    # Solo en el 360 (v:0); los close-ups llevan su propio CLOSEUP_VBITRATE.
    _vb_num="${VBITRATE%[kKmM]}"; _vb_suf="${VBITRATE:${#_vb_num}}"
    if [[ "$_vb_num" =~ ^[0-9]+$ ]]; then _vb_buf="$(( _vb_num * 2 ))${_vb_suf}"
    else _vb_buf="$VBITRATE"; fi              # "2.5M": sin aritmética, buffer = 1 s
    VID_VOD=(-preset p5 -tune hq -rc vbr -cq 21
             -maxrate:v:0 "$VBITRATE" -bufsize:v:0 "$_vb_buf")
    VID_LIVE=(-preset p4 -tune ll -rc cbr -delay 0)
    ;;
  *) echo "CODEC desconocido: '$CODEC' (usa 'vp9', 'h264' o 'h264_nvenc')"; exit 1 ;;
esac

# ── ID de run: nombres de segmento ÚNICOS por arranque ──────────────────────
#  Los segmentos se sirven como inmutables (cache larga en el CDN). Si cada run
#  reusara los mismos nombres (chunk_0_00001…), tras reiniciar el live CloudFront
#  seguiría sirviendo el segmento VIEJO cacheado (contenido de hace rato). Con un
#  RUN_ID por arranque los nombres nunca colisionan → el CDN nunca sirve restos.
RUN_ID="${RUN_ID:-$(date +%y%m%d%H%M%S)}"

# ── Empaquetado DASH (común): un manifest, 2 adaptation sets ────────────────
#  dash_segment_type=auto → cada stream en su contenedor; $ext$ resuelve la
#  extensión por representación (init_<run>_0.m4s vídeo / init_<run>_1.webm audio).
DASH_COMMON=(
  -f dash -dash_segment_type auto -seg_duration "$SEG"
  -use_template 1 -use_timeline 1
  -init_seg_name "init_${RUN_ID}_\$RepresentationID\$.\$ext\$"
  -media_seg_name "chunk_${RUN_ID}_\$RepresentationID\$_\$Number%05d\$.\$ext\$"
)

# ── AdaptationSets dinámicos ────────────────────────────────────────────────
#  Orden de streams de salida (= orden de -map):  0 = vídeo 360,
#  1..NCLOSE = close-ups (cada uno en su AdaptationSet, son contenidos distintos),
#  NCLOSE+1 = audio Opus multicanal. Sin close-ups → "id=0,streams=0 id=1,streams=1"
#  (idéntico al de siempre). En el player, RepresentationID 0 = 360 y 1..N = close-ups.
AS_STR="id=0,streams=0"
_asid=1
for ((i=0; i<NCLOSE; i++)); do AS_STR+=" id=${_asid},streams=$((i+1))"; ((_asid++)); done
AS_STR+=" id=${_asid},streams=$((NCLOSE+1))"

# Mapas de los close-ups: input (2+NSTEMS+i) en modo archivo (tras vídeo, FOA y
#  stems); en captura (2+i), tras vídeo y audio multicanal (los stems son canales).
#  Los recortes (crop:) salen de un -filter_complex propio sobre el vídeo 0; los
#  ficheros y las cámaras, de sus inputs, numerados solo entre ellos.
CLOSE_MAPS=(); CROP_FC=""; CROP_JSON=""; _nfile=0; _ncrop=0
_inbase=$(( 2 + NSTEMS )); [[ "$CAPTURE" == "1" ]] && _inbase=2
IFS=':' read -r _cw _ch <<< "${CLOSEUP_SCALE:-1280:720}"
for ((i=0; i<NCLOSE; i++)); do
  c="${CLOSE_ARR[i]}"
  if [[ "$c" == crop:* ]]; then
    IFS=':' read -r _ az el hfov <<< "$c"
    # Alto del encuadre que da exactamente la proporción de salida (proyección plana).
    vfov=$(awk -v h="$hfov" -v w="$_cw" -v hh="$_ch" 'BEGIN{pi=atan2(0,-1); printf "%.3f", 2*atan2(sin(h*pi/360)/cos(h*pi/360)*hh/w,1)*180/pi}')
    yaw=$(awk -v a="$az" 'BEGIN{printf "%.3f", -a}')       # v360: yaw = -azimuthDeg
    _sh=""; [[ "$CROP_SHARPEN" != "0" ]] && _sh=",cas=${CROP_SHARPEN}"
    CROP_FC+="[cs${_ncrop}]v360=input=e:output=flat:yaw=${yaw}:pitch=${el}:h_fov=${hfov}:v_fov=${vfov}:w=${_cw}:h=${_ch}:interp=${CROP_INTERP}${_sh},format=yuv420p[crop${i}];"
    CLOSE_MAPS+=(-map "[crop${i}]")
    CROP_JSON+="${CROP_JSON:+,}{\"rep\":\"$((i+1))\",\"name\":\"${CLOSE_NAME[i]}\",\"crop\":{\"azimuthDeg\":${az},\"elevationDeg\":${el},\"hFovDeg\":${hfov},\"vFovDeg\":${vfov}}}"
    ((_ncrop++)) || true
  else
    CROP_JSON+="${CROP_JSON:+,}{\"rep\":\"$((i+1))\",\"name\":\"${CLOSE_NAME[i]}\"}"
    CLOSE_MAPS+=(-map "$((_inbase + _nfile)):v:0")
    ((_nfile++)) || true
  fi
done
CROP_ARGS=()
if (( _ncrop > 0 )); then
  _split="[0:v]split=${_ncrop}"; for ((k=0; k<_ncrop; k++)); do _split+="[cs${k}]"; done
  CROP_ARGS=(-filter_complex "${_split};${CROP_FC%;}")
fi

# Ensambla los args de codificación de vídeo en VENC, según haya close-ups o no.
#  $1 = nombre de un array con las opciones específicas del modo (VID_VOD/VID_LIVE).
assemble_venc() {
  local -n _mode="$1"
  VENC=("${VID_COMMON[@]}")
  if (( NCLOSE == 0 )); then
    VENC+=("${VF[@]}" -b:v "$VBITRATE")
  else
    # Filtros y bitrate POR stream (el genérico -vf afectaría a todos los vídeos).
    [[ -n "$VF_CHAIN" ]] && VENC+=(-filter:v:0 "$VF_CHAIN")
    VENC+=(-b:v:0 "$VBITRATE")
    for ((i=0; i<NCLOSE; i++)); do
      # Un recorte ya sale escalado y en 4:2:0 de su filter_complex, y ffmpeg no
      # deja poner un -filter a un stream que viene de un grafo complejo.
      local c="${CLOSE_ARR[i]}" chain="$CLOSEUP_VF_CHAIN"
      if [[ "$c" == cam:* ]]; then
        # Re-timed to the 360's frame rate (a webcam drops frames in low light,
        # and GOP counts frames: keyframes must land on segment boundaries), and
        # held back by its delay so it shows the same instant as the 360.
        parse_cam "$c"
        chain="fps=${FPS}${chain:+,$chain}"
        [[ "$CAM_DELAY" != 0 ]] && chain="setpts=PTS+${CAM_DELAY}/1000/TB,$chain"
      fi
      [[ -n "$chain" && "$c" != crop:* ]] && VENC+=(-filter:v:$((i+1)) "$chain")
      VENC+=(-b:v:$((i+1)) "$CLOSEUP_VBITRATE")
    done
  fi
  VENC+=("${_mode[@]}")
}

# ── UDP inputs: a big receive FIFO, and an overrun that drops packets instead of
#  ending the input. ffmpeg opens its inputs one after another, and while it
#  opens the mic and the cameras (seconds) nobody reads the UDP one: with the
#  default FIFO it overran at startup and the 360 died for good ("Circular buffer
#  overrun"), freezing every video track that came out of it. Options already in
#  the URL win.
udp_url() {
  local u="$1"
  [[ "$u" == udp://* ]] || { printf '%s' "$u"; return; }
  [[ "$u" == *fifo_size=* ]]        || u+="$([[ "$u" == *\?* ]] && echo '&' || echo '?')fifo_size=${UDP_FIFO:-1000000}"
  [[ "$u" == *overrun_nonfatal=* ]] || u+="&overrun_nonfatal=1"
  printf '%s' "$u"
}

# ── Live cameras of the close-ups (cam:), appended to IN_ARGS in CLOSE_ARR order
#  among the non-crop entries, which is what CLOSE_MAPS numbered them by.
add_cam_input() {   # $1 = cam:… entry
  parse_cam "$1"
  local q=(-thread_queue_size 1024)
  if [[ "$CAM_DEV" == *://* ]]; then
    IN_ARGS+=("${q[@]}" -fflags nobuffer -i "$(udp_url "$CAM_DEV")")
  else
    IN_ARGS+=("${q[@]}" -f v4l2 -framerate "${CAM_FPS:-$FPS}")
    [[ -n "$CAM_FMT" ]]  && IN_ARGS+=(-input_format "$CAM_FMT")
    [[ -n "$CAM_SIZE" ]] && IN_ARGS+=(-video_size "$CAM_SIZE")
    IN_ARGS+=(-i "$CAM_DEV")
  fi
}

# ── Construcción de inputs y filtro de audio según haya stems o no ──────────
#  Input 0 = vídeo, input 1 = FOA, inputs 2..(1+N) = stems.
#  Con stems usamos -filter_complex: convertir FOA, bajar cada stem a mono y
#  amerge → 4+N canales discretos. Sin stems, -af sobre el FOA (camino de 4ch).
build_inputs() {   # $1 = "live" | "vod"  → rellena IN_ARGS y A_ARGS globales
  local mode="$1"

  # FOA_FILTER lee los canales 0..3 del lecho por índice. Con un fichero de más
  # canales ffmpeg cogería los cuatro primeros sin protestar, y la escena sonaría
  # girada o plana sin dar la cara. Que se note aquí y no en la Quest.
  local bedch; bedch=$(ffprobe -v error -select_streams a:0 \
                       -show_entries stream=channels -of csv=p=0 "$AUDIO" 2>/dev/null || echo '')
  if [[ -n "$bedch" && "$bedch" != 4 ]]; then
    echo "ERROR: el lecho '$AUDIO' tiene $bedch canales; se esperan 4 (B-format FOA)."
    echo "       Extrae los 4 buenos:  ./make-bed.sh -l '$AUDIO'"
    exit 1
  fi

  IN_ARGS=()
  local loop=()
  [[ "$mode" == "live" ]] && loop=(-stream_loop -1 -re)

  IN_ARGS+=("${loop[@]}" -i "$VIDEO")
  IN_ARGS+=("${loop[@]}" -i "$AUDIO")
  for s in "${STEM_ARR[@]}"; do
    IN_ARGS+=("${loop[@]}" -i "$s")
  done
  # Close-ups de fichero: inputs extra tras los stems (índices 2+NSTEMS..). Los
  # recortes no abren nada: salen del vídeo 0.
  for c in "${CLOSE_ARR[@]}"; do
    [[ "$c" == crop:* ]] && continue
    if [[ "$c" == cam:* ]]; then add_cam_input "$c"; continue; fi
    IN_ARGS+=("${loop[@]}" -i "$c")
  done

  if (( NSTEMS == 0 )); then
    # Camino clásico de 4 canales FOA.
    A_FILTER=(-af "$FOA_FILTER")
    MAP_AUDIO=(-map 1:a:0)
  else
    # filter_complex: [foa] + [s0..sN-1] → amerge (4+N canales).
    local fc="[1:a]${FOA_FILTER}[foa];"
    local merge_in="[foa]"
    local k=2
    for ((i=0; i<NSTEMS; i++)); do
      fc+="[${k}:a]pan=mono|c0=0.5*c0+0.5*c1[s${i}];"
      merge_in+="[s${i}]"
      ((k++))
    done
    fc+="${merge_in}amerge=inputs=$((NSTEMS+1))[aout]"
    A_FILTER=(-filter_complex "$fc")
    MAP_AUDIO=(-map "[aout]")
  fi
}

# ── Inputs en modo CAPTURA (USB/UDP) ────────────────────────────────────────
#  Input 0 = vídeo (v4l2 o UDP).  Input 1 = audio multicanal (el X32 por ALSA,
#  o UDP con todo el audio junto). El FOA y los stems se EXTRAEN por índice de
#  canal del input 1, no son inputs separados.
build_inputs_capture() {
  IN_ARGS=()
  local q=(-thread_queue_size 1024)

  # — Vídeo — `-framerate` da timestamps regulares (CFR). NO usar
  #   -use_wallclock_as_timestamps: ataba el timing del MPD a la hora de LLEGADA
  #   real de cada frame → con una captura de entrega irregular (el antiguo bridge de la X4) y el arranque
  #   desfasado de v4l2 vs ALSA, audio y vídeo quedaban desincronizados en el
  #   propio manifiesto → tirones/repeticiones en directo. El delay A/V se aplica
  #   abajo con el filtro adelay, no por timestamps.
  case "$VIDEO_SRC" in
    usb)
      IN_ARGS+=("${q[@]}" -f v4l2 -framerate "$VIDEO_FR")
      [[ -n "$VIDEO_INFORMAT" ]] && IN_ARGS+=(-input_format "$VIDEO_INFORMAT")
      [[ -n "$VIDEO_SIZE" ]]     && IN_ARGS+=(-video_size "$VIDEO_SIZE")
      IN_ARGS+=(-i "$VIDEO_DEVICE") ;;
    udp)
      [[ -n "$VIDEO_URL" ]] || { echo "VIDEO_SRC=udp pero VIDEO_URL vacío"; exit 1; }
      IN_ARGS+=("${q[@]}" -fflags nobuffer -i "$(udp_url "$VIDEO_URL")") ;;
    *) echo "VIDEO_SRC desconocido: '$VIDEO_SRC' (usa 'usb' o 'udp')"; exit 1 ;;
  esac

  # — Audio multicanal (un solo input) — Sin wallclock ni -itsoffset (ver arriba).
  case "$AUDIO_SRC" in
    # -acodec: ffmpeg pide pcm_s16le por defecto y muchas interfaces UAC2 (X32 y
    # similares) sólo aceptan S32_LE → "cannot set sample format ... Invalid
    # argument" al arrancar. `arecord -D hw:X,0 --dump-hw-params` lista lo admitido.
    usb) IN_ARGS+=("${q[@]}" -f alsa -acodec "${AUDIO_CODEC:-pcm_s32le}" -channels "$AUDIO_CHANNELS" -i "$AUDIO_DEVICE") ;;
    udp)
      [[ -n "$AUDIO_URL" ]] || { echo "AUDIO_SRC=udp pero AUDIO_URL vacío"; exit 1; }
      IN_ARGS+=("${q[@]}" -fflags nobuffer -i "$(udp_url "$AUDIO_URL")") ;;
    *) echo "AUDIO_SRC desconocido: '$AUDIO_SRC' (usa 'usb' o 'udp')"; exit 1 ;;
  esac

  # — Close-up cameras (inputs 2..): crops need no input, files are not allowed here.
  for c in "${CLOSE_ARR[@]}"; do
    [[ "$c" == cam:* ]] && add_cam_input "$c"
  done

  # — Extracción FOA por índice + conversión (A→B opcional, luego FuMa/AmbiX) —
  local f0="${FOA_CH_ARR[0]}" f1="${FOA_CH_ARR[1]}" f2="${FOA_CH_ARR[2]}" f3="${FOA_CH_ARR[3]}"
  local fc="[1:a]pan=4.0|c0=c${f0}|c1=c${f1}|c2=c${f2}|c3=c${f3}[foasel];"
  if [[ "$FOA_AFORMAT" == "1" ]]; then
    # A-format del NT-SF1 → B-format FuMa → AmbiX.
    fc+="[foasel]${A2B_FILTER}[foab];[foab]pan=4.0|c0=1.41421356*c0|c1=c2|c2=c3|c3=c1${BED_VOL:+,$BED_VOL}[foa];"
  else
    fc+="[foasel]${FOA_FILTER}[foa];"
  fi

  # — Cada stem = 1 canal del input 1, por índice —
  local merge_in="[foa]"
  # A stem with no channel ('-' or empty: a file stem with no live patch) stays in
  # the output as silence, so channel 4+i still belongs to scene.stems[i] in the
  # player. Dropping it would shift every later stem onto the wrong musician.
  for ((i=0; i<NSTEMS; i++)); do
    local sc="${STEM_CH_ARR[i]}"
    if [[ "$sc" =~ ^[0-9]+$ ]]; then
      fc+="[1:a]pan=mono|c0=c${sc}[s${i}];"
    else
      fc+="[1:a]pan=mono|c0=0*c0[s${i}];"
    fi
    merge_in+="[s${i}]"
  done

  local out
  if (( NSTEMS == 0 )); then
    fc="${fc%;}"; out="[foa]"
  else
    fc+="${merge_in}amerge=inputs=$((NSTEMS+1))[aout]"; out="[aout]"
  fi
  # Delay A/V con el filtro adelay (rellena silencio inicial), NO con itsoffset/
  # wallclock: aquél acoplaba el timing del MPD y daba xrun/desincronía. Positivo
  # = audio más tarde (compensa el vídeo retrasado por el stitching). :all=1 lo
  # aplica a los 4 (o 4+N) canales.
  if [[ "$AUDIO_DELAY" != "0" && -n "$AUDIO_DELAY" ]]; then
    fc+=";${out}adelay=${AUDIO_DELAY}:all=1[adly]"; out="[adly]"
  fi
  A_FILTER=(-filter_complex "$fc")
  MAP_AUDIO=(-map "$out")
}

echo "  códec vídeo : $CODEC ($SEGTYPE)   FOA: $FORMAT   stems: $NSTEMS   audio: $ABITRATE"
[[ -n "$SCALE" ]] && echo "  escala      : $SCALE"
if (( NCLOSE > 0 )); then
  echo "  close-ups   : $NCLOSE pista(s) de vídeo extra (RepresentationID 1..$NCLOSE)  escala: ${CLOSEUP_SCALE:-original}  bitrate: $CLOSEUP_VBITRATE"
  for c in "${CLOSE_ARR[@]}"; do echo "    · $c"; done
  (( _ncrop > 0 )) && echo "  recortes    : $_ncrop del 360 (v360 interp=$CROP_INTERP, cas=$CROP_SHARPEN) → $OUT/closeups.json"
fi
# Qué pista es de qué músico y, si es un recorte, de dónde sale: el player lo
# pone encima de la esfera en el sitio exacto. Con los ángulos de ESTE encode:
# si luego se recalibra en el editor, el recorte sigue saliendo de donde salió
# hasta re-encodear.
if (( NCLOSE > 0 )); then
  printf '{"closeups":[%s]}\n' "$CROP_JSON" > "$OUT/closeups.json"
fi
if [[ "$CAPTURE" == "1" ]]; then
  echo "  captura     : vídeo[$VIDEO_SRC]=${VIDEO_SRC/usb/$VIDEO_DEVICE}${VIDEO_URL:+ $VIDEO_URL}   audio[$AUDIO_SRC]=${AUDIO_SRC/usb/$AUDIO_DEVICE}${AUDIO_URL:+ $AUDIO_URL}"
  echo "  FOA canales : ${FOA_CH}${FOA_AFORMAT:+  (A-format NT-SF1→B: ${FOA_AFORMAT})}"
  [[ "$AUDIO_DELAY" != "0" && -n "$AUDIO_DELAY" ]] && echo "  delay audio : ${AUDIO_DELAY} ms (adelay, +=audio más tarde)"
  (( NSTEMS > 0 )) && { echo "  patch stems (canal del device → orden de salida 4..$((3+NSTEMS))):"; for ((i=0;i<NSTEMS;i++)); do sc="${STEM_CH_ARR[i]}"; [[ "$sc" =~ ^[0-9]+$ ]] && echo "    · ch $sc → stem $i" || echo "    · (no channel) → stem $i: silence"; done; }
elif (( NSTEMS > 0 )); then
  echo "  orden stems (canales 4..$((3+NSTEMS))):"; for s in "${STEM_ARR[@]}"; do echo "    · $s"; done
fi

case "$MODE" in
  # ──────────────────────────────────────────────────────────────────────────
  vod)
    echo "▶ VOD → $OUT/manifest.mpd"
    build_inputs vod
    assemble_venc VID_VOD
    ffmpeg -y \
      "${IN_ARGS[@]}" \
      -map_metadata -1 -map_chapters -1 \
      "${CROP_ARGS[@]}" \
      -map 0:v:0 "${CLOSE_MAPS[@]}" "${MAP_AUDIO[@]}" \
      "${VENC[@]}" \
      "${A_FILTER[@]}" "${AUDIO_ENC[@]}" \
      "${DASH_COMMON[@]}" -adaptation_sets "$AS_STR" \
      "$OUT/manifest.mpd"
    echo "✓ Listo. Canales de audio:"
    grep -o 'AudioChannelConfiguration[^/]*' "$OUT/manifest.mpd" || true
    if [[ -n "${S3_BUCKET:-}" ]]; then
      OUT="$OUT" S3_BUCKET="$S3_BUCKET" REGION="${S3_REGION:-}" ONESHOT=1 bash upload-s3.sh
    fi
    ;;

  # ──────────────────────────────────────────────────────────────────────────
  live)
    if [[ "$CAPTURE" == "1" ]]; then
      echo "▶ LIVE CAPTURE (USB/UDP) → $OUT/manifest.mpd   [Ctrl-C to stop]"
    else
      echo "▶ LIVE (file loop) → $OUT/manifest.mpd   [Ctrl-C to stop]"
    fi
    if [[ "$CODEC" == "vp9" && -z "$SCALE" ]]; then
      echo "  WARNING: VP9 at native 4K does NOT keep real time on CPU (~0.95x) → stalls."
      echo "    Options:  SCALE=2560:1280 ./stream.sh live   (scaled VP9, ~1.6x)"
      echo "          or: CODEC=h264 ./stream.sh live         (native 4K, ~2.3x)"
    fi
    if [[ "$CAPTURE" == "1" && "$FOA_AFORMAT" == "1" ]]; then
      echo "  WARNING: NT-SF1 A→B uses the standard capsule order (FLU,FRD,BLD,BRU)."
      echo "    If the soundfield sounds rotated/flipped, reorder FOA_CH or flip signs in A2B_FILTER."
    fi
    REMOVE=1; [[ "${KEEP:-0}" == "1" ]] && REMOVE=0
    # ── Publicación a S3 en paralelo (si S3_BUCKET está definido) ────────────
    UPLOADER_PID="" WATCH_PID=""
    trap 'for p in $UPLOADER_PID $WATCH_PID; do kill "$p" 2>/dev/null; done; true' EXIT INT TERM
    if [[ -n "${S3_BUCKET:-}" ]]; then
      echo "  publishing → $S3_BUCKET   (upload-s3.sh en background)"
      OUT="$OUT" S3_BUCKET="$S3_BUCKET" REGION="${S3_REGION:-}" INTERVAL="${S3_INTERVAL:-1}" \
        bash upload-s3.sh &
      UPLOADER_PID=$!
    fi
    # ── Stall watchdog ──────────────────────────────────────────────────────
    #  A capture device that drops off the USB bus does not always make ffmpeg
    #  fail: it keeps the dead handle, stops that track and goes on publishing
    #  the others. The manifest then names an audio (or video) that never moves,
    #  players freeze, and nothing reports an error. So watch the segments each
    #  representation writes: if one stops for STALL_S while the stream is up
    #  (or all of them stop), stop ffmpeg and exit with a message that names it.
    #  STALL_S=0 turns it off.
    STALL_S="${STALL_S:-$(( SEG * 4 > 10 ? SEG * 4 : 10 ))}"
    STALL_FILE="$OUT/.stall"; rm -f "$STALL_FILE"; touch "$STALL_FILE.start"
    if (( STALL_S > 0 )); then
      ( set +e
        declare -A LAST=() KIND=()
        while sleep "$SEG"; do
          now=$(date +%s); newest=0
          # Newest segment per representation of THIS run (chunk_<session>_<rep>_<n>.<ext>).
          while read -r mt name; do
            rep="${name#chunk_*_}"; rep="${rep%%_*}"; mt="${mt%.*}"
            (( mt > ${LAST[$rep]:-0} )) && LAST[$rep]=$mt
            case "$name" in *.webm) KIND[$rep]=audio ;; *) KIND[$rep]=video ;; esac
          done < <(find "$OUT" -maxdepth 1 -name 'chunk_*' -newer "$STALL_FILE.start" -printf '%T@ %f\n' 2>/dev/null)
          (( ${#LAST[@]} )) || continue
          for r in "${!LAST[@]}"; do (( LAST[$r] > newest )) && newest=${LAST[$r]}; done
          why=""
          if (( now - newest > STALL_S )); then
            why="no track has written a segment for $(( now - newest )) s (capture or encoder frozen)"
          else
            for r in "${!LAST[@]}"; do
              (( newest - LAST[$r] > STALL_S )) &&
                why+="${why:+, }representation $r (${KIND[$r]}) stopped $(( now - LAST[$r] )) s ago"
            done
            [[ -n "$why" ]] && why+=" while the rest keeps going: its capture device probably dropped off (USB) or was taken by another program"
          fi
          if [[ -n "$why" ]]; then
            echo "$why" > "$STALL_FILE"
            pkill -INT -P $$ -x ffmpeg; sleep 3; pkill -KILL -P $$ -x ffmpeg
            exit 0
          fi
        done ) &
      WATCH_PID=$!
    fi
    if [[ "$CAPTURE" == "1" ]]; then build_inputs_capture; else build_inputs live; fi
    assemble_venc VID_LIVE
    # ── Perfil DASH live según destino ──────────────────────────────────────
    #  Directo (sin S3): baja latencia CMAF (-streaming/-ldash) → muy fluido.
    #  Por CDN (S3): los chunks parciales + consistencia eventual rompen el
    #  player → usamos segmentado robusto (segmentos completos) y ventana más
    #  amplia para que las lecturas tardías del CDN sigan encontrando el segmento.
    #  Forzar con LOWLATENCY=1|0.
    if [[ -n "${S3_BUCKET:-}" ]]; then LOWLATENCY="${LOWLATENCY:-0}"; else LOWLATENCY="${LOWLATENCY:-1}"; fi
    LIVE_LL=(); WIN=(-window_size 5 -extra_window_size 5)
    if [[ "$LOWLATENCY" == "1" ]]; then
      LIVE_LL=(-streaming 1 -ldash 1)
    else
      WIN=(-window_size 6 -extra_window_size 12)   # CDN: más colchón de segmentos
    fi
    ffmpeg -y \
      "${IN_ARGS[@]}" \
      "${CROP_ARGS[@]}" \
      -map 0:v:0 "${CLOSE_MAPS[@]}" "${MAP_AUDIO[@]}" \
      "${VENC[@]}" \
      "${A_FILTER[@]}" "${AUDIO_ENC[@]}" \
      "${DASH_COMMON[@]}" -adaptation_sets "$AS_STR" \
      "${LIVE_LL[@]}" \
      "${WIN[@]}" -remove_at_exit "$REMOVE" \
      "$OUT/manifest.mpd" || rc=$?
    rm -f "$STALL_FILE.start"
    if [[ -f "$STALL_FILE" ]]; then
      echo "✕ LIVE STOPPED: $(cat "$STALL_FILE")." >&2
      echo "  Players would have frozen with no error. Fix the device, then start the live again." >&2
      rm -f "$STALL_FILE"
      exit 3
    fi
    exit "${rc:-0}"
    ;;

  *)
    echo "Modo desconocido: '$MODE'   (usa 'vod' o 'live')"; exit 1 ;;
esac
