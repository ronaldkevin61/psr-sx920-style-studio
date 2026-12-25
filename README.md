# PSR-SX920 Style Studio

Mobile-first **Yamaha PSR-SX920 Style Creator**, clean-room MIT **SFF2 / SFF GE** (`CASM`/`Ctb2`/`OTSc`/`FNRc`) binary engine, **complete official PSR-SX920 MIDI mapping database**, **browser Arranger Simulator** (SpessaSynth SoundFont2 + physical-modeling Indian Percussion synth), **bidirectional Web MIDI USB-to-Host** hardware connection, and **gated 6-phase audio-to-style wizard**.

## Live Mobile Web App (GitHub Pages)

- **HTTPS Link for Mobile & Desktop:** https://ronaldkevin61.github.io/psr-sx920-style-studio/
  - Runs the full Mobile Studio Shell, **Play** Arranger Deck, **MIDI Map** Explorer (2,403 melodic voices, 89 drum/SFX kits incl. `IndianKit`, 82 MegaVoice maps, 27 S.Art2/S.Art+ maps, DSP/Effect lists, MIDI CC/NRPN/SysEx), **Custom Expansion Pack Importer** (`.ins`, `.txt`, CSV, JSON, manual), `.sty`/`.mid` editor/validator/exporter, **USB-to-Host Web MIDI**, and **6-Phase Interactive Demo Wizard** directly in the browser.
  - Connect a running **Python AI Backend** URL in **Settings** for full server-side MP3/WAV/FLAC/M4A & YouTube URL stem separation (`Demucs htdemucs_6s` + 5-stem DrumSep + `basic-pitch` ONNX + optional BYOK Gemini Advisor).

## Quick Start (Full-Stack Local Mode)

```bash
# 1. Backend (Python 3.12)
python3 -m venv backend/.venv
backend/.venv/bin/pip install torch torchaudio --index-url https://download.pytorch.org/whl/cpu
backend/.venv/bin/pip install -r backend/requirements.txt
backend/.venv/bin/pip install --no-deps basic-pitch==0.4.0

# 2. Fetch official Yamaha PSR-SX920 Data List & Additional Data List (already committed under data/yamaha_sx920/)
backend/.venv/bin/python scripts/fetch_yamaha_sx920_data.py

# 3. Frontend (Node 22)
cd frontend && npm install && npm run build && cd ..

# 4. Run unified FastAPI + built UI server
backend/.venv/bin/uvicorn app.main:app --app-dir backend --host 0.0.0.0 --port 8000
```

Open `http://localhost:8000` in Chrome/Edge (or connect your PSR-SX920 via USB-to-Host cable to stream all 8 Style channels live and drive chords from the physical keyboard).

## Running Automated Tests

```bash
# Backend (54 pytest tests: Yamaha DB, SFF2 codec, Audio AI pipeline, FastAPI gated API)
backend/.venv/bin/pytest backend/tests -v

# Frontend (49 Vitest tests: SFF2 binary round-trip, 35-chord CASM, Arranger clock, Expansion importer, Web MIDI, IndianKit)
cd frontend && npm run typecheck && npm test && npm run build
```

## Official Yamaha PSR-SX920 Data Coverage

Parsed directly from Yamaha's official `.xlsx` Data List & Additional Data List and cross-validated **2,395 / 2,395 (100.0%)** against Yamaha's official `.txt` patch scripts:
- **2,403 melodic voices** (`S.Art2`, `S.Art+`, `S.Art!`, `MegaVoice`, `Organ Flutes`, `Live!`, `Cool!`, `Sweet!`, `Regular`, `GM/XG`, `GM2`, Additional)
- **89 drum/SFX kits** (63 with per-key note & alt-group mappings, incl. `IndianKit` Tabla/Baya/Dhol/Dholak/Mridangam/Manjira)
- **82 MegaVoice maps**, **27 S.Art2/S.Art+ maps**, **60 Reverb / 108 Chorus / 360 Variation & Insertion effects**, **654 styles**, **535 Multi Pad banks**, **246 KBD Harmony/Arp**, **VH tables**, and **full CC / NRPN / RPN / XG SysEx protocol tables**.

## Physical PSR-SX920 USB Load Checklist

1. Download `<StyleName>.S920.sty` from **Phase 6** or **Library**.
2. Copy the `.sty` file onto a **FAT32-formatted USB flash drive**.
3. Insert the drive into the PSR-SX920 **USB TO DEVICE** port.
4. Press **[STYLE]** → **USB** tab → select your `.S920.sty` (or copy to **USER** drive).
5. Enjoy `Intro I–III`, `Main A–D`, `Fill AA–DD`, `Break (Fill BA)`, `Ending I–III`, and `OTS 1–4`!

## License

MIT — see [LICENSE](LICENSE). Official Yamaha data files are fetched directly from Yamaha's public CDN. Browser SoundFont (`MuseScore_General_Lite.sf3`, 39 MB) is MIT/CC0/Public Domain.
