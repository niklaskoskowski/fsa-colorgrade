# AutoGrade 2 – Formula Student Austria · automatische Primärkorrektur für DaVinci Resolve Studio

Panel-Plugin (Workflow Integration, macOS). Arbeitet im Standard-Node-Baum der FSA-Color-Doku und füllt die ersten vier Korrektur-Nodes selbstständig:

| Node | Was AutoGrade setzt (per CDL) | Regel der Doku |
|---|---|---|
| `EXP` | Offset (alle Kanäle gleich) = Belichtung des Motivs | keine Farbverschiebung |
| `BAL` | Slope pro Kanal = Gain. Weißabgleich, Kameraabgleich, Hautton | nur Gain, Node-Gamma **Linear** |
| `CONTRAST` | Slope + Offset = Kontrast um Pivot, optional Power (Gamma) für Tiefen/Lichter | keine Farbverschiebung |
| `SAT` | Slope = Gain im **HSV**-Node (nur Kanal 2 aktiv) | keine Farbverschiebung |

Alle anderen Nodes (NR, TEMP, HDR, WARPER, CURVES, TRIM, PW1–3, TEXTURE, FINAL) fasst das Plugin nie an.

Außerdem:
- sortiert Clips nach Kamera in die **Color Groups** der Doku (C-Log2, C-Log3, RWG, S-Log3_cine, …)
- misst **szenenbezogen**: Für das Analyse-Proxy wird der Post-Clip `DWG>709` der Gruppen kurz abgeschaltet und danach wieder eingeschaltet. Gemessen wird also direkt in DaVinci Wide Gamut / Intermediate, ohne Annahmen über Tonemapping oder Ausgabe-Gamma.
- markiert Lichtsprünge und WB-Drift (Clipfarbe + Marker), merkt sich analysierte Clips
- A/B-Schalter: alle vier AUTO-Nodes aus/an
- optionale Look-LUT in einem Node `LOOK`

## Installation

```bash
cd at.fsaustria.autograde
chmod +x setup.sh
./setup.sh            # ./setup.sh --link zum Weiterentwickeln
```
Resolve neu starten → **Workspace → Workflow Integrations → AutoGrade**. Braucht Resolve **Studio**.

## Einrichten: ein Klick

**Auto-Setup** (Tab Clips) erledigt die Schritte 1–3 der Doku:

1. **Projekt:** Color Science „DaVinci YRGB“, Timeline-Farbraum DaVinci WG/Intermediate. Gesetzt per API und danach zurückgelesen.
2. **Color Groups:** legt jede benötigte Gruppe an und sortiert die Clips ein.
3. **Pre-/Post-Clip:** Die API kann keinen CST-Effekt einfügen, aber eine LUT/DCTL auf den vorhandenen Node setzen. AutoGrade erzeugt deshalb pro Gruppe eine **DCTL** mit der Hersteller-Formel (`CAM>DWG`) und eine für die Ausgabe (`DWG>709`, Gamma 2.2, luminanzbasiertes Tonemapping). DCTL rechnet exakt, ohne LUT-Interpolation. Nimmt Resolve die DCTL nicht an, wird automatisch eine 65er 3D-LUT gesetzt.
   - Formeln hinterlegt für: Rec.709, sRGB, AWG3, AWG4, RWG, C-Log2, C-Log3, S-Log3, S-Log3_cine, V-Log, F-Log2, D-Log, BWG.
   - Nicht hinterlegt (kein gesicherter Standard): N-Log, D-LogM, GoPro, Insta360, A-Log2, F-Log2C. Die Gruppe wird angelegt, den CST setzt ihr dort von Hand.
   - Gruppen-Nodes, in denen schon etwas liegt (z. B. Felix' echte CST-Effekte), bleiben **unverändert**. Wer lieber Resolves CST nutzt, ersetzt die DCTL einfach im selben Node.
4. **Node-Baum aus der Gallery:** Auto-Setup durchsucht PowerGrade- und Still-Alben, exportiert die Stills im Hintergrund und nimmt das erste, dessen Grade die Nodes EXP, BAL, CONTRAST und SAT enthält. Neue Clips bekommen diesen Baum dann automatisch. Alternativen unter *Einstellungen → Node-Baum*:
   - Still aus der Gallery-Liste wählen,
   - exportierte Datei angeben: `.drx` direkt oder das `.dpx`, neben dem Resolve die gleichnamige `.drx` ablegt,
   - Clip unter dem Playhead erfassen,
   - `.drx` in den Plugin-Ordner `templates/` legen (gilt dann für alle).
   - Ohne Vorlage greift der **Kompaktmodus**: bei unberührten Clips eine CDL in Node 1.

Was bleibt von Hand:
- **RED:** In Projekt → Camera RAW → RED „Decode using: Project“ mit REDWideGamutRGB / Log3G10. Dafür gibt es keinen API-Zugriff. Alternative ohne diesen Schritt: Pipeline **RCM**, dort entwickelt Resolve RAW automatisch in den Arbeitsfarbraum.
- Gruppen ohne hinterlegte Formel (siehe oben).

## Workflow

1. Timeline öffnen, **Einlesen**: Kamera erkennen, Gruppe zuweisen.
2. **Neue Clips analysieren**: Proxy rendern, messen, die vier Nodes füllen.
3. Modus, Stärke, WB-Ziel und Kontrast-Regel rechnen sofort neu, ohne neue Analyse.
4. Orange/gelbe Clips am Marker prüfen (EXP bzw. BAL keyframen).
5. Ab hier normale Handarbeit in den restlichen Nodes. 🔒 sperrt einen Clip für AutoGrade.

Clips, die schon von Hand in einer anderen Gruppe liegen, lässt das Plugin dort.

## Sicherheitsnetz: Grade-Versionen

Vor dem ersten Eingriff legt AutoGrade pro Clip eine lokale Grade-Version **„AutoGrade“** an und arbeitet nur darin. Was vorher auf dem Clip lag, bleibt als eigene Version erhalten. Zurück geht es per Rechtsklick auf den Clip → *Local Versions* oder im Panel mit **Original-Versionen laden**. Abschaltbar unter *Einstellungen → Farb-Pipeline*.

## Wie Felix arbeiten

- **Felix-strikt** (*Einstellungen → Regeln*): CONTRAST bekommt nur Kontrast + Pivot (Power = 1). Standard ist „Kontrast + Pivot + Gamma“, das trifft Schwarz- und Weißpunkt genauer.
- Von Hand weiterarbeiten geht jederzeit: Werte in EXP/BAL/CONTRAST/SAT überschreiben und den Clip 🔒 sperren, oder ↺ zurücksetzen und komplett manuell graden.
- Pipeline **RCM** bleibt als Alternative (Eingangsfarbraum pro Clip statt Gruppen), mit denselben Nodes.

## So wird gerechnet

- **EXP:** mittenbetonter Luma-Median ohne Himmel/Spitzlichter gegen den Zielwert. 1 Blende = Offset 0.0733 in DaVinci Intermediate.
- **BAL:** neutrale Flächen der Mitten in DWG linear. Ziel = Median aller Clips der Timeline (Kameraabgleich), anteilig Richtung neutral. Gesichter (MediaPipe, lokal) werden gegen die Hauttonlinie (123°) gemessen und eingerechnet. Luminanzneutral.
- **CONTRAST:** Pivot = Motivhelligkeit nach EXP, bleibt exakt stehen. Slope (und Power) so, dass Schwarzpunkt (2. Perzentil) und Weißpunkt (98.) ihre Ziele möglichst treffen, ohne die Tiefen abzureißen.
- **SAT:** Median-Chroma pro Kamera auf den gemeinsamen Median (±8 % / ±15 %).

## Grenzen der Resolve-API (Stand Resolve 20/21)

- Schreiben kann die API in einen Node nur **CDL** (Slope/Offset/Power/Sättigung) und **LUT**. Wheels, Kontrast-Regler, Curves, Qualifier, Windows, Node-Gamma/-Farbraum und das Anlegen von Nodes sind nicht erreichbar. Deshalb kommt der Node-Baum aus einem Template, und Kontrast wird als Slope/Offset gesetzt.
- Ob Resolve CDL-Werte an den Primary-Wheels anzeigt, ist nicht dokumentiert. Bitte beim ersten Lauf prüfen.
- Keine Keyframes: Lichtsprünge werden nur markiert.
- Ist SAT nicht als HSV-Node eingerichtet, würde der Gain die Helligkeit ändern. Dann *Sättigungs-Node → CDL-Sättigung* wählen.

## Fehlersuche

- **Status „Gruppe fehlt“ (Tan):** Group nach Doku anlegen, Name exakt wie in den Kameraprofilen (`group`).
- **Status „Kamera?“ (Lila):** Kamera per Dropdown zuweisen oder Kameraprofil ergänzen (Regex auf Dateiname, Metadaten oder Bin).
- **Messung „über die Ausgabe“ im Protokoll:** Der Post-Clip ließ sich nicht schalten. Es wird dann mit einem genäherten Tonemapping gemessen.
- **Nach einem Absturz:** Beim nächsten Einlesen schaltet das Plugin die Post-Clip-Nodes wieder ein und meldet das.
- Render-Einstellungen stehen nach der Analyse auf dem Proxy: vor dem Export die eigene Vorlage laden.

## Tests

`node tests/core.test.js` · `node tests/service.mock.test.js` · `python3 tests/ui_test.py`
