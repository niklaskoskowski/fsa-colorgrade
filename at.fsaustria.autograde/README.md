# AutoGrade 2 – Formula Student Austria · automatische Primärkorrektur für DaVinci Resolve Studio

Panel-Plugin (Workflow Integration, macOS). Arbeitet im Standard-Node-Baum der FSA-Color-Doku und füllt die ersten vier Korrektur-Nodes selbstständig:

| Node | Was AutoGrade setzt (per CDL) | Regel der Doku |
|---|---|---|
| `EXP` | Offset (alle Kanäle gleich) = Belichtung des Motivs | keine Farbverschiebung |
| `BAL` | Slope pro Kanal = Gain. Weißabgleich, Kameraabgleich, Hautton | nur Gain, Node-Gamma **Linear** |
| `CONTRAST` | Slope + Offset = Kontrast um Pivot, optional Power (Gamma) für Tiefen/Lichter | keine Farbverschiebung |
| `SAT` | Slope = Gain im **HSV**-Node (nur Kanal 2 aktiv) | keine Farbverschiebung |

Zusätzlich, wenn die Lichter überstrahlen: der **Highlights-Regler** im `EXP`-Node, und bei Rauschen **Temporal NR** im Node `NR` (siehe *Regler, die die API nicht kennt*). Wo das nicht geht, Ersatz: weicher Rolloff als 1D-LUT im EXP-Node bzw. Marker mit NR-Empfehlung. Eine fremde LUT im EXP-Node bleibt unangetastet.

Alle anderen Nodes (TEMP, HDR, WARPER, CURVES, TRIM, PW1–3, TEXTURE, FINAL) fasst das Plugin nie an. `NR` nur über eine optionale NR-Vorlage (siehe unten).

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

Der Tab **Clips** führt in vier Schritten durch; der nächste Schritt ist orange umrandet, jeder Knopf erklärt, was er tut.

1. **Projekt einrichten** (Auto-Setup): Projektwerte, **alle** Color Groups (auch für Kameras, die noch nicht in der Timeline sind), Pre-/Post-Clip, Node-Baum.
2. **Analysieren & korrigieren**: Proxy rendern, messen, die vier Nodes füllen. Clips mit unplausiblem CST werden automatisch in Rec.709 gelegt und neu gemessen.
3. **Auffällige Clips prüfen**: Clipfarbe + Marker mit Text, was zu tun ist. Filter „Probleme“ in der Liste.
4. **Vergleichen & weitergraden**: A/B, neu berechnen, Original-Versionen.

## Zuordnungsregeln (Felix)

- **Bilder** (JPG, PNG, TIFF, HEIC, …) → immer Gruppe **sRGB**.
- **8 Bit** ist selten Log: erkennt AutoGrade eine Log-Kamera, der Clip hat aber 8 Bit (Clip-Attribut „Bit Depth“), kommt er in **Rec.709** und wird markiert (Beige). Unbekannte 8-Bit-Clips ebenfalls Rec.709.
- **Sicherheitsebene CST**: Nach der Messung wird geprüft, ob das Bild überhaupt stimmen kann – Neon-Sättigung (> 15 % der Pixel), Farbclipping (> 8 %) oder extremer Farbstich (> 1 Blende). Dann: Clip in Gruppe **Rec.709** („damit macht man nichts falsch“), neu messen, violett markieren + Marker. Ist er auch in Rec.709 auffällig, bleibt er dort und wird zur Handprüfung markiert (kein Hin und Her). Eine Kamera-Auswahl von Hand schlägt den Fallback. Clips, die von Hand in einer Gruppe liegen, werden nur markiert.

## Rauschen (NR)

AutoGrade exportiert pro Clip ein Standbild in voller Auflösung (das Proxy ist dafür zu klein) und misst das Rauschen in den flachsten Bildbereichen. Ab σ 1.5 (Luma) bzw. 2.0 (Chroma, 8-Bit-Codewerte) wird der Clip türkis markiert, der Marker enthält die Einstellung für **Motion Effects → Temporal NR: Mo.Est. Type Better, Frames 3, Threshold** (bewusst eher zu niedrig).

Die API kann Motion Effects nicht setzen. Für echte Automatik: einen Clip mit dem Node-Baum nehmen, im Node `NR` Temporal NR einstellen und unter *Einstellungen → Node-Baum → NR-Vorlage* erfassen (oder als `.drx` nach `templates/nr/` legen). Verrauschte Clips, deren Baum AutoGrade gesetzt hat, bekommen dann diese Variante.

## Regler, die die API nicht kennt

Die Scripting-API (auch Resolve 21) setzt in einem Node nur CDL und LUT. Highlights, Shadows, Kontrast/Pivot als Regler, Motion Effects usw. sind nicht erreichbar.
AutoGrade geht deshalb über den Grade selbst:

1. Clip-Grade als Gallery-Still exportieren (`.drx`, danach wieder gelöscht),
2. im Grade-Body (zstd-komprimiertes Protobuf) **nur** die eigenen Nodes per Label ändern – `EXP`: Highlights, `NR`: Temporal NR (Frames 3, Luma/Chroma-Threshold pro Clip),
3. mit `Graph.ApplyGradeFromDRX` zurückschreiben.

Alle anderen Nodes, Fenster, Qualifier, OFX, LUTs bleiben byte-genau (getestet an echten Resolve-19- und -21-Captures).
Nicht angefasst werden Clips mit **Keyframes** (würden verloren gehen) und mit **Magic Mask** u. ä. (Masken stecken nicht im Grade) – dort greift der Ersatz.
Mo.Est. Type „Better“ hat noch keine bekannte Parameter-ID: mit einer **NR-Vorlage** (einmal im Node NR einstellen und erfassen) übernimmt AutoGrade Felix' Motion-Effects-Einstellungen komplett und setzt nur die Thresholds pro Clip.

**Selbsttest** (*Diagnose → Regler-Zugriff*): am Clip unter dem Playhead Highlights −50 setzen, Wirkung über `ExportLUT` messen, Wert zurücklesen, Original wiederherstellen. Kalibriert dabei, welcher Reglerwert dem gemessenen Überstrahlen entspricht. Einmal pro Resolve-Version laufen lassen.
Voraussetzung: Resolves Electron bringt Node ≥ 22.15 mit (zstd). Sonst meldet der Selbsttest das und AutoGrade nutzt den Ersatz.

Format und Parameter-IDs: Reverse-Engineering von [davinci-resolve-mcp](https://github.com/samuelgursky/davinci-resolve-mcp) (MIT), siehe `THIRD_PARTY_NOTICES.md`.

## Update

*Diagnose → Update* (oder das orange **⬆ Update** oben) holt den neuesten Stand von `main` direkt aus GitHub und installiert ihn in den Plugin-Ordner; danach Plugin-Fenster neu öffnen. `setup.sh` übergibt den Plugin-Ordner dafür dem Benutzer – bestehende Installationen **einmal** neu mit `./setup.sh` installieren. Im Entwicklermodus (`--link`) stattdessen `git pull`.

## Belichtung (EXP) nach dem Blueprint

Der EXP-Node steht auf Gamma **Linear**. Belichtung = **Gain** wie eine Blende (+1 Blende = ×2), **kein Offset** im Log-Raum – ein Offset hebt dort das Schwarz (milchig). Gain bekommt Y = R = G = B, Lift bleibt neutral. Das Schwarz setzt der CONTRAST-Node: Kontrast um den festen **Pivot 0.336** (18 % Grau in DaVinci Intermediate).

Der Selbsttest (*Diagnose → Regler-Zugriff*) erkennt, ob der EXP-Node wirklich auf Linear steht, und stellt *Einstellungen → Regeln → EXP-Node* passend ein. Ein EXP-Node im Log (DI) wird weiter unterstützt (alter Weg mit Offset).

## Nachtszenen / Low-Key

Motiv wirklich dunkel (unter 15 %, Lichtquellen wie Lampen, LEDs, Beamer zählen nicht): Signal im **unteren Drittel** lassen, nicht auf Tageslicht strecken (Ziel einstellbar, Standard 24 %). Belichtung nur über Gain; bei Rauschen bei **+1.5 Blenden gedeckelt**. Schwarz über CONTRAST. Highlights nur, wenn große helle Flächen (z. B. Leinwand) ins Clipping laufen – nie wegen einzelner Lichtpunkte; bei großen flach geclippten Flächen (> 5 %) höchstens −35.

## Ausgabe

*Einstellungen → Farb-Pipeline → Ausgabe*: **Rec.709 · Gamma 2.4** (Standard), **Rec.709 · Gamma 2.2** (Web/LCD), **DCI-P3 · Gamma 2.6** (Kino, DCI-Weiß per Bradford angepasst – Grau bleibt neutral). Umschalten tauscht den Post-Clip aller Gruppen, die AutoGrade befüllt hat; eigene CSTs bleiben.

**Sättigung in den Lichtern komprimieren** (Schalter unter der Ausgabe, **standardmäßig aus**): läuft ein Farbkanal im Post-Clip über das Knie (Standard 0.8, linear), wird die Sättigung dieses Pixels weich zurückgenommen – wie Gamut-Mapping im Resolve-CST bzw. Lum vs Sat am Clipping-Rand. Helligkeit und Farbton bleiben, unter dem Knie ändert sich kein Pixel. Hilft bei hellem Himmel am Horizont, Neon-Westen, Scheinwerfern und clippenden Hautlichtern (die sonst nach Orange kippen). Wirkt nur auf Post-Clips von AutoGrade; wer einen eigenen CST nutzt, schaltet dort Gamut-Mapping ein. Bei RCM wird der Projekt-Ausgabefarbraum gesetzt und zurückgelesen. Messmodell und Scope-Ziele folgen der Ausgabe.

## Scopes prüfen

Nach dem Schreiben misst AutoGrade das **fertige Bild** – ein Still inklusive Post-Clip, so wie die Scopes es zeigen (Nodes nach SAT, z. B. LOOK, kurz aus) – und führt nach, bis Schwarz und Mitten stimmen (bis zu 4 Runden):
- Belichtung: über den EXP-Gain (Fehler in Blenden → Gain × 2^Fehler),
- Schwarz: über CONTRAST (Kontrast um Pivot 0.336), erst wenn die Belichtung sitzt.

Ziel ist das geplante Ergebnis (inkl. Stärke und Grenzen) – die Prüfung korrigiert, wo Resolve anders reagiert als das Modell. Dabei misst sie, wie stark der Gain wirklich wirkt; steht der EXP-Node doch im Log, trifft sie trotzdem (Sekanten-Schritt). Die gemessenen Werte stehen pro Clip in der Liste („Scopes: Schwarz · Mitte · Weiß“). Kostet pro Clip ein paar Stills und Grade-Exporte.

## Sättigung

SAT zielt auf ein absolutes Chroma-Niveau der bunten Bildteile (75. Perzentil, Ziel 0.13, einstellbar), berücksichtigt, dass CONTRAST die Chroma schon mit anhebt, gleicht Kameras untereinander an und begrenzt bei Neonfarben und Hauttönen.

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
- Kein API-Zugriff auf Regler wie Highlights oder Motion Effects – AutoGrade umgeht das über den Grade (`.drx`), siehe oben.
- Ist SAT nicht als HSV-Node eingerichtet, würde der Gain die Helligkeit ändern. Dann *Sättigungs-Node → CDL-Sättigung* wählen.

## Fehlersuche

- **Status „Gruppe fehlt“ (Tan):** Group nach Doku anlegen, Name exakt wie in den Kameraprofilen (`group`).
- **Status „Kamera?“ (Lila):** Kamera per Dropdown zuweisen oder Kameraprofil ergänzen (Regex auf Dateiname, Metadaten oder Bin).
- **Messung „über die Ausgabe“ im Protokoll:** Der Post-Clip ließ sich nicht schalten. Es wird dann mit einem genäherten Tonemapping gemessen.
- **Nach einem Absturz:** Beim nächsten Einlesen schaltet das Plugin die Post-Clip-Nodes wieder ein und meldet das.
- Render-Einstellungen stehen nach der Analyse auf dem Proxy: vor dem Export die eigene Vorlage laden.

## Tests

`node tests/core.test.js` · `node tests/drx.test.js` · `node tests/updater.test.js` · `node tests/service.mock.test.js` · `python3 tests/ui_test.py`
