#!/bin/bash
# AutoGrade – Installation für DaVinci Resolve Studio (macOS)
#   ./setup.sh          → installiert eine Kopie
#   ./setup.sh --link   → Entwicklermodus: verlinkt diesen Ordner (Änderungen sofort aktiv)
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ID="at.fsaustria.autograde"
BMD="/Library/Application Support/Blackmagic Design/DaVinci Resolve"
DEST_ROOT="$BMD/Workflow Integration Plugins"
LUT_DIR="$BMD/LUT/AutoGrade"
MODEL="$HERE/models/blaze_face_short_range.tflite"
MODEL_URL="https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/latest/blaze_face_short_range.tflite"

say() { printf "\033[1;33m▸\033[0m %s\n" "$*"; }
ok()  { printf "\033[1;32m✓\033[0m %s\n" "$*"; }
die() { printf "\033[1;31m✗ %s\033[0m\n" "$*"; exit 1; }

[[ "$(uname)" == "Darwin" ]] || die "Dieses Script ist für macOS."

# 1) WorkflowIntegration.node aus der Resolve-Installation holen
if [[ ! -f "$HERE/WorkflowIntegration.node" ]]; then
  say "Suche WorkflowIntegration.node in der Resolve-Installation …"
  NODE_SRC="$(find "$BMD/Developer" -name WorkflowIntegration.node 2>/dev/null | head -n 1 || true)"
  [[ -n "$NODE_SRC" ]] || die "Nicht gefunden. Ist DaVinci Resolve Studio installiert? (Help → Documentation → Developer)"
  cp "$NODE_SRC" "$HERE/WorkflowIntegration.node"
fi
ok "WorkflowIntegration.node vorhanden"

# 2) Gesichtserkennungs-Modell (optional, für Hauttöne)
mkdir -p "$HERE/models"
if [[ ! -s "$MODEL" ]]; then
  say "Lade Gesichtserkennungs-Modell (MediaPipe BlazeFace, ~230 KB) …"
  if curl -fsSL -o "$MODEL" "$MODEL_URL"; then ok "Modell geladen"; else
    rm -f "$MODEL"; printf "  Hinweis: Download fehlgeschlagen – AutoGrade läuft, aber ohne Hautton-Korrektur.\n"
  fi
else
  ok "Modell vorhanden"
fi

# 3) LUT-Ordner für die Look-Presets (für den aktuellen Benutzer beschreibbar)
say "Lege LUT-Ordner an (Admin-Passwort nötig) …"
sudo mkdir -p "$LUT_DIR"
sudo chown "$(id -un)" "$LUT_DIR"
ok "LUT-Ordner: $LUT_DIR"

# 4) Plugin installieren
sudo mkdir -p "$DEST_ROOT"
sudo rm -rf "$DEST_ROOT/$ID"
if [[ "${1:-}" == "--link" ]]; then
  sudo ln -s "$HERE" "$DEST_ROOT/$ID"
  ok "Verlinkt (Entwicklermodus): $DEST_ROOT/$ID → $HERE"
else
  sudo rsync -a --exclude tests --exclude '.DS_Store' "$HERE/" "$DEST_ROOT/$ID/"
  # Plugin-Ordner gehört dem Benutzer → Updates aus dem Plugin heraus ohne Admin-Passwort
  sudo chown -R "$(id -un)" "$DEST_ROOT/$ID"
  # installierten Stand merken (für „Update prüfen“)
  COMMIT="$(git -C "$HERE" rev-parse HEAD 2>/dev/null || true)"
  if [[ -n "$COMMIT" ]]; then
    FILES="$(cd "$HERE" && git ls-files . | grep -v '^tests/' | sed 's/.*/"&"/' | paste -sd, -)"
  else
    # ohne Git (Download per curl): Stand von GitHub, Dateiliste aus dem Ordner
    COMMIT="$(curl -fsSL -H 'User-Agent: AutoGrade-Setup' -H 'Accept: application/vnd.github.sha' https://api.github.com/repos/niklaskoskowski/fsa-colorgrade/commits/main 2>/dev/null | grep -E '^[0-9a-f]{40}$' || true)"
    FILES="$(cd "$HERE" && find . -type f ! -path './tests/*' ! -name '.DS_Store' ! -name 'WorkflowIntegration.node' ! -path './models/*' | sed 's|^\./||; s/.*/"&"/' | paste -sd, -)"
  fi
  if [[ -n "$COMMIT" ]]; then
    printf '{"commit":"%s","date":"%s","files":[%s]}\n' "$COMMIT" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$FILES" > "$DEST_ROOT/$ID/version.json"
  fi
  ok "Installiert: $DEST_ROOT/$ID"
fi
sudo xattr -dr com.apple.quarantine "$DEST_ROOT/$ID" 2>/dev/null || true

echo
ok "Fertig. Resolve neu starten → Workspace → Workflow Integrations → AutoGrade"
