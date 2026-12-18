import logging
import os
import re
import tempfile
from typing import Any, Dict, List

import pdfplumber
from pydantic import BaseModel, Field

from backend.core.providers.factory import get_llm_provider
from backend.core.providers.langchain_provider import extract_pdf_text_chunks
from backend.utils.path_safety import safe_path

logger = logging.getLogger("DnDAssistant.ModuleParser")


class _ModuleNpcStatsSchema(BaseModel):
    STR: int = 10
    DEX: int = 10
    CON: int = 10
    INT: int = 10
    WIS: int = 10
    CHA: int = 10


class _ModuleNpcTraitSchema(BaseModel):
    name: str
    description: str = ""


class _ModuleNpcWeaponSchema(BaseModel):
    name: str
    attack_bonus: str = "+0"
    damage_dice: str = "1d4"
    is_custom: bool = True


class _ModuleNpcSchema(BaseModel):
    name: str
    role: str = ""
    ac: int = 10
    hp_max: int = 10
    char_level: int = 1
    speed: int = 30
    stats: _ModuleNpcStatsSchema = Field(default_factory=_ModuleNpcStatsSchema)
    features_traits: List[_ModuleNpcTraitSchema] = Field(default_factory=list)
    weapons: List[_ModuleNpcWeaponSchema] = Field(default_factory=list)
    page_number_for_art: int = 0


class _ModuleNpcListSchema(BaseModel):
    npcs: List[_ModuleNpcSchema] = Field(default_factory=list)


# Ensure images directory exists
MODULE_PICS_DIR = "data/module_pics"
os.makedirs(MODULE_PICS_DIR, exist_ok=True)


class ModuleParserService:
    def __init__(self):
        self.provider = get_llm_provider()
        self._cleanup_old_images()

    def _cleanup_old_images(self, max_age_hours=24):
        """Removes module images older than max_age_hours to prevent storage bloat."""
        import time

        now = time.time()
        for filename in os.listdir(MODULE_PICS_DIR):
            filepath = os.path.join(MODULE_PICS_DIR, filename)
            if os.path.isfile(filepath):
                file_age = now - os.path.getctime(filepath)
                if file_age > max_age_hours * 3600:
                    try:
                        os.remove(filepath)
                    except OSError:
                        pass

    def upload_pdf_to_gemini(self, pdf_path: str):
        """Uploads a PDF module to AI Provider File API and returns the file ID."""
        if not self.provider:
            raise ValueError("LLM Provider not initialized.")

        logger.info(f"Uploading {pdf_path} to AI Provider...")
        return self.provider.upload_file(file_path=pdf_path)

    def extract_npcs(self, uploaded_file) -> List[Dict[str, Any]]:
        """Asks Gemini to extract all NPCs and their page numbers."""
        if not self.provider:
            return []

        prompt = """
        You are a D&D Assistant reading an official Adventure Module.
        Extract all named NPCs and notable unique monsters found in this module.
        For each NPC, provide a comprehensive statblock mapping to a character sheet format.
        Provide:
        - name: The name of the NPC
        - role: Their role or brief description (1-2 sentences)
        - ac: Armor Class (integer)
        - hp_max: Hit Points (integer)
        - char_level: Challenge Rating or estimated level (integer, default 1)
        - speed: Speed in feet (integer, default 30)
        - stats: An object containing STR, DEX, CON, INT, WIS, CHA (all integers)
        - features_traits: An array of objects, each with "name" and "description" (for their special traits and abilities)
        - weapons: An array of objects for their attacks, each with "name" (e.g. Longsword), "attack_bonus" (e.g. "+5"), and "damage_dice" (e.g. "1d8+3"). Set is_custom to true for monster attacks.
        - page_number_for_art: The integer page number (1-indexed based on the PDF file) where their primary artwork is located. 0 if none.

        Respond ONLY with a valid JSON array of objects. Example:
        [
          {
             "name": "Klarg",
             "role": "Bugbear boss",
             "ac": 16,
             "hp_max": 27,
             "char_level": 2,
             "speed": 30,
             "stats": {"STR": 15, "DEX": 14, "CON": 13, "INT": 8, "WIS": 11, "CHA": 9},
             "features_traits": [{"name": "Brute", "description": "Melee damage deals one extra die"}],
             "weapons": [{"name": "Morningstar", "attack_bonus": "+4", "damage_dice": "2d8+2", "is_custom": true}],
             "page_number_for_art": 12
          }
        ]
        """

        try:
            fid = uploaded_file.name if hasattr(uploaded_file, "name") else uploaded_file
            if isinstance(fid, str) and fid.startswith("localfile://"):
                raw_path = fid[len("localfile://") :]
                try:
                    local_pdf = safe_path(raw_path, scope="uploads")
                except ValueError:
                    local_pdf = safe_path(raw_path, scope="module_pics")
                all_chunks = extract_pdf_text_chunks(local_pdf)
                if not all_chunks:
                    return []
                seen_names: set[str] = set()
                aggregated: List[Dict[str, Any]] = []
                # Process module in chunk batches (up to 16 chunks) so later chapters are covered too
                for offset in range(0, min(len(all_chunks), 16), 4):
                    batch = "\n\n---\n\n".join(all_chunks[offset : offset + 4])[:24000]
                    batch_prompt = (
                        f"<module_context>\n{batch}\n</module_context>\n\n"
                        f'{prompt}\n\nRespond with valid JSON (either an array or {{"npcs": [...]}}).'
                    )
                    batch_npcs = self.provider.generate_json(
                        prompt=batch_prompt, schema=_ModuleNpcListSchema, temperature=0.0
                    )
                    npc_items = (
                        batch_npcs.get("npcs") if isinstance(batch_npcs, dict) else batch_npcs
                    )
                    if isinstance(npc_items, list):
                        for npc in npc_items:
                            if isinstance(npc, dict):
                                key = str(npc.get("name") or "").strip().lower()
                                if key and key not in seen_names:
                                    seen_names.add(key)
                                    aggregated.append(npc)
                return aggregated

            file_ids = [fid]
            npcs = self.provider.generate_json_from_files(
                file_ids=file_ids, prompt=prompt, temperature=0.0
            )
            return npcs if npcs else []
        except Exception as e:
            logger.error(f"Failed to extract NPCs: {e}")
            return []

    def extract_image_from_page(self, pdf_path: str, page_num: int, npc_name: str) -> str:
        """
        Extracts the largest image from a specific page using pdfplumber.
        Returns the path to the saved image.
        """
        if page_num <= 0:
            return None

        raw_pdf = str(pdf_path or "").strip()
        if not raw_pdf or not raw_pdf.lower().endswith(".pdf"):
            return None
        resolved_pdf = os.path.realpath(raw_pdf)
        allowed_roots = (
            os.path.realpath("data"),
            os.path.realpath(tempfile.gettempdir()),
            os.path.realpath("."),
        )
        if not any(os.path.commonpath([root, resolved_pdf]) == root for root in allowed_roots):
            logger.warning("Blocked disallowed pdf_path: %r", pdf_path)
            return None

        try:
            with pdfplumber.open(resolved_pdf) as pdf:
                # Page numbers are 1-indexed, pdfplumber is 0-indexed
                if page_num > len(pdf.pages):
                    return None

                page = pdf.pages[page_num - 1]
                images = page.images

                if not images:
                    return None

                # Find the largest image by area (width * height)
                largest_image = max(images, key=lambda img: img["width"] * img["height"])

                # Extract the image
                # In pdfplumber, you can crop the page to the image bounding box and save it as an image
                bbox = (
                    largest_image["x0"],
                    largest_image["top"],
                    largest_image["x1"],
                    largest_image["bottom"],
                )
                cropped_page = page.crop(bbox)
                pil_image = cropped_page.to_image(resolution=150).original

                # Save it
                safe_name = re.sub(r"[^a-zA-Z0-9]", "_", npc_name).lower()
                image_filename = f"{safe_name}_{page_num}.png"
                image_path = os.path.join(MODULE_PICS_DIR, image_filename)

                pil_image.save(image_path)
                return image_path

        except Exception as e:
            logger.error(f"Failed to extract image for {npc_name} from page {page_num}: {e}")
            return None


class ModuleDocumentStore:
    """Provider-agnostic PDF chunk index for universal adventure module session prep & NPC lookup."""

    def __init__(self, pdf_path: str, *, max_pages: int = 80) -> None:
        self.pdf_path = pdf_path
        self.chunks: List[str] = extract_pdf_text_chunks(pdf_path, max_pages=max_pages)

    def retrieve_context(self, query: str, *, top_k: int = 5, max_chars: int = 24000) -> str:
        """Select top relevant PDF chunks by term overlap, falling back to leading chunks."""
        if not self.chunks:
            return ""
        terms = {t.lower() for t in re.findall(r"[a-zA-Z0-9]{3,}", query or "")}
        if not terms:
            selected = self.chunks[:top_k]
        else:
            scored = sorted(
                enumerate(self.chunks),
                key=lambda pair: (
                    sum(1 for term in terms if term in pair[1].lower()),
                    -pair[0],
                ),
                reverse=True,
            )
            selected = [chunk for _, chunk in scored[:top_k]]

        output: List[str] = []
        used = 0
        for chunk in selected:
            if used + len(chunk) > max_chars and output:
                break
            output.append(chunk[: max(0, max_chars - used)])
            used += len(output[-1])
        return "\n\n---\n\n".join(output)

    def ask(self, query: str, provider: Any = None) -> str:
        """Answer a module question using retrieved chunks and the user's active LLM provider."""
        llm = provider or get_llm_provider()
        context = self.retrieve_context(query)
        prompt = (
            "Use the following adventure module excerpts to answer the DM's request accurately.\n\n"
            f"<module_excerpts>\n{context}\n</module_excerpts>\n\n"
            f"DM Request:\n{query}"
        )
        return llm.generate_text(prompt, use_cache=False)
