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
| [`pdf_exporter.py`](../../../backend/utils/pdf_exporter.py) | Fills official D&D character sheet PDF form fields (`data/pdf_mappings/5E_CharacterSheet_Fillable.pdf`, mapped by `standard_5e.json` & `standard_2024.json`) from `CharacterSchema` using ReportLab / PyPDF: maps Saving Throw checkboxes to `Check Box 11, 18–22` (never Death Saves `12–17`), populates `ProficienciesLang`, signed skill modifiers, currency, `hp_current`, auto-fit weapon `/DA` fonts, deduplicated features (collapsing scaling-tier, generic choice-parent, and combined `A & B` duplicates) spilling onto Page 2 `Feat+Traits`, omits the blank Page 3 Spellcasting Sheet for pure non-casters and cantrip-only Arcane Archers (rendering Monk Ki/Focus Save DC + Martial Arts die and Arcane Archer `Arcane Shot Save DC` on Page 1 instead), populates Page 2 `Allies` with companion/Wild Shape summaries, and exports standalone companion/Wild Shape sheets via `build_companion_pdf_data` / `export_companion_to_pdf` (`#263`). |
| [`pdf_importer.py`](../../../backend/utils/pdf_importer.py) | Extracts AcroForm fields, annotations, visual layout text, and tables from uploaded PDF character sheets using `pdfplumber` and `pypdf`. |
| [`image_utils.py`](../../../backend/utils/image_utils.py) | Streaming image upload validation (`stream_validated_image_upload`, magic-byte verification, secure filename sanitization) and portrait utilities. |
| [`homebrew_pdf.py`](../../../backend/utils/homebrew_pdf.py) | Compiles custom items and spell cards into printable PDF handouts. |
