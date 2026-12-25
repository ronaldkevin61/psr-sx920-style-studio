# PSR-SX920 Style Studio

Mobile-first Yamaha PSR-SX920 Style Creator, SFF2/SFF GE (`CASM`/`Ctb2`/`OTSc`/`FNRc`) Binary Engine, Complete Official PSR-SX920 MIDI Mapping Database, and Browser Arranger Simulator with bidirectional Web MIDI USB-to-Host support.

> **Status:** Build Phase 1 — Official Yamaha PSR-SX920 MIDI DB & SFF2 Binary Engine.

## Repository Layout

- `scripts/fetch_yamaha_sx920_data.py` — Fetches and parses official Yamaha PSR-SX920 Data List & Additional Data List Excel workbooks and cross-validates against official `.txt` patch scripts.
- `data/yamaha_sx920/` — Complete normalized JSON MIDI mapping database for PSR-SX920.
- `data/samples/` — Hardware-validated sample `.S920.sty` (SFF2) style files.
- `backend/app/models/` — Pydantic v2 schemas for Yamaha SFF2 Style AST, CASM rules, OTS, and FNRc metadata.
- `backend/app/sff2/` — Clean-room MIT SFF2 / SFF GE binary codec, hardware validator, and demo style generators.
- `backend/tests/` — Automated pytest verification suite.

## Setup (Phase 1)

```bash
python3 -m venv backend/.venv
backend/.venv/bin/pip install -r backend/requirements.txt
backend/.venv/bin/python scripts/fetch_yamaha_sx920_data.py
backend/.venv/bin/pytest backend/tests -v
```

## License

MIT — see [LICENSE](LICENSE). Official Yamaha data files are downloaded directly from Yamaha's public CDN by the reproducible fetch script.
