# 🛠️ Subsystem: Backend Utilities (`backend/utils/`)

## 📌 Overview
The `backend/utils/` package contains low-level helpers, mathematical formulas, dice mechanics, PDF generation engines, and filesystem security filters.

---

## 🔑 Key Modules

| Module | Responsibility |
| :--- | :--- |
| [`path_safety.py`](../../../backend/utils/path_safety.py) | **Security:** Provides `safe_path(filepath, scope="portraits"|"uploads")` to guarantee that file access stays within allowed directories, preventing path traversal attacks (`../`). |
| [`url_safety.py`](../../../backend/utils/url_safety.py) | **Security:** Provides `sanitize_story_image_url()` validating `/api/v1/...` internal paths & `http(s)://` URLs cleanly from `backend/utils/` (`#268`) and `validate_ai_base_url()` enforcing `http(s)://` + blocking cloud metadata IMDS endpoints (`169.254.0.0/16`, `metadata.google.internal`) while allowing local Ollama/LAN tabletop URLs (`#204`). |
| [`dnd_math.py`](../../../backend/utils/dnd_math.py) | Fundamental math formulas: ability score modifier calculation `floor((score - 10) / 2)` and proficiency bonus scaling by level. |
| [`dice.py`](../../../backend/utils/dice.py) | Dice rolling engine: parses complex expressions (e.g. `2d6 + 1d4 + 3`), handles Advantage/Disadvantage, and evaluates critical hits. |
| [`pdf_exporter.py`](../../../backend/utils/pdf_exporter.py) | Fills official D&D character sheet PDF form fields (`data/pdf_mappings/5E_CharacterSheet_Fillable.pdf`) from `CharacterSchema` using ReportLab / PyPDF (populating Page 2 `Allies` with companion/Wild Shape summaries) and generates separate standalone companion or active Wild Shape printable sheets via `build_companion_pdf_data` / `export_companion_to_pdf` (`#263`). |
| [`pdf_importer.py`](../../../backend/utils/pdf_importer.py) | Extracts AcroForm fields, annotations, visual layout text, and tables from uploaded PDF character sheets using `pdfplumber` and `pypdf`. |
| [`image_utils.py`](../../../backend/utils/image_utils.py) | Character portrait image processing, secure filename generation (`{char_id}.png`), and thumbnail generation. |
| [`homebrew_pdf.py`](../../../backend/utils/homebrew_pdf.py) | Compiles custom items and spell cards into printable PDF handouts. |
| [`api_client.py`](../../../backend/utils/api_client.py) | HTTP client wrapper for third-party network communications. |
