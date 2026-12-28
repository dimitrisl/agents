# 🛠️ Subsystem: Backend Utilities (`backend/utils/`)

## 📌 Overview
The `backend/utils/` package contains low-level helpers, PDF generation/import engines, image/audio validation, and filesystem/URL security filters.

---

## 🔑 Key Modules

| Module | Responsibility |
| :--- | :--- |
| [`path_safety.py`](../../../backend/utils/path_safety.py) | **Security:** Provides `safe_path(filepath, scope="portraits"|"uploads"|"module_pics")` to guarantee that file access stays within allowed directories, preventing path traversal attacks (`../`). |
| [`url_safety.py`](../../../backend/utils/url_safety.py) | **Security:** Provides `sanitize_story_image_url()` validating `/api/v1/...` internal paths & `http(s)://` URLs cleanly from `backend/utils/` (`#268`) and `validate_ai_base_url()` enforcing `http(s)://` + blocking cloud metadata IMDS endpoints (`169.254.0.0/16`, `metadata.google.internal`) while allowing local Ollama/LAN tabletop URLs (`#204`). |
| [`audio_validator.py`](../../../backend/utils/audio_validator.py) | **Security:** Validates uploaded audio file magic bytes, MIME types, and size bounds before session transcription. |
| [`import_utils.py`](../../../backend/utils/import_utils.py) | Helpers for normalizing imported D&D Beyond / Foundry VTT / JSON character sheets into `CharacterSchema`. |
| [`pdf_exporter.py`](../../../backend/utils/pdf_exporter.py) | Orchestrates character & companion/Wild Shape PDF exports (`export_character_to_pdf`, `export_companion_to_pdf`), validating `layout in ("vector", "fillable")` and failing closed (`None`) if the mapping JSON fails to load. Supports both the default pure-Python ReportLab Clean Vector 5e/2024 Sheet ([`vector_pdf_sheet.py`](../../../backend/utils/vector_pdf_sheet.py)) with automatic continuation pages and the optional fillable WotC AcroForm template (`data/pdf_mappings/5E_CharacterSheet_Fillable.pdf`, mapped by `standard_5e.json` & `standard_2024.json`). Maps Saving Throw checkboxes to `Check Box 11, 18–22` (never Death Saves `12–17`), populates `ProficienciesLang`, signed skill modifiers, currency, `hp_current`, auto-fit weapon `/DA` fonts, deduplicated features spilling onto Page 2 `Feat+Traits`, omits blank Page 3 Spellcasting Sheets for pure non-casters, 2014 Totem Warriors, and cantrip-only Arcane Archers (rendering Monk Ki/Focus Save DC + Martial Arts die and Arcane Archer `Arcane Shot Save DC` on Page 1), and embeds SSRF-safe portraits (`_load_portrait_bytes` with hardcoded `allow_redirects=False`). |
| [`vector_pdf_sheet.py`](../../../backend/utils/vector_pdf_sheet.py) | Pure-Python ReportLab Clean Vector 5e/2024 Character Sheet renderer (`render_vector_character_sheet`). Draws the classic 3-column chamfered double-border 5e layout (ribbon banner with multiclass `Class & Level` + `RACE`/`SPECIES` & `INSPIRATION`/`HEROIC INSPIRATION` edition parity, shaded ability strip + ovals, double-ring Skill Expertise dots, companion/Wild Shape stat-derived skills, AC shield, spent Hit Dice & live Death Save circles, clamped beveled coin tags, portrait embed with corrupted-stream fallback, logical-paragraph full-width reflow across Page 2 & bounded continuation pages capped at `MAX_OVERFLOW_PAGES = 10`, and optional 3-column Spellcasting Page 3 with Multiclass Warlock Pact Magic slots, no prepared dots on Cantrips, and direct `char_data["spells"]` rendering) with thread-safe Unicode font registration and zero AcroForm/OCR artifacts. |
| [`pdf_importer.py`](../../../backend/utils/pdf_importer.py) | Extracts AcroForm fields, annotations, visual layout text, and tables from uploaded PDF character sheets using `pdfplumber` and `pypdf`. |
| [`image_utils.py`](../../../backend/utils/image_utils.py) | Streaming image upload validation (`stream_validated_image_upload`, magic-byte verification, secure filename sanitization) and portrait utilities. |
| [`homebrew_pdf.py`](../../../backend/utils/homebrew_pdf.py) | Compiles custom items and spell cards into printable PDF handouts. |
