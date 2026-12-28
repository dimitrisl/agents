import io
import socket
from unittest.mock import MagicMock, patch

import pytest
from PIL import Image

from backend.core.constants import EDITION_2014, EDITION_2024
from backend.utils.pdf_exporter import _load_portrait_bytes, export_character_to_pdf
from backend.utils.url_safety import validate_public_image_url


def _make_image_bytes(
    fmt: str = "JPEG", mode: str = "RGB", size: tuple[int, int] = (48, 64)
) -> bytes:
    buf = io.BytesIO()
    img = Image.new(mode, size, color=(120, 40, 180) if mode == "RGB" else (120, 40, 180, 200))
    img.save(buf, format=fmt)
    return buf.getvalue()


def _fake_getaddrinfo(ips: list[str]):
    def _resolver(host, port, type=0):
        results = []
        for ip in ips:
            family = socket.AF_INET6 if ":" in ip else socket.AF_INET
            sockaddr = (ip, port or 443, 0, 0) if family == socket.AF_INET6 else (ip, port or 443)
            results.append((family, socket.SOCK_STREAM, 6, "", sockaddr))
        return results

    return _resolver


def _make_mock_response(
    *,
    status_code: int = 200,
    content_type: str = "image/jpeg",
    body: bytes = b"",
    content_length: str | None = None,
    peer_ip: str | None = "151.101.1.140",
):
    resp = MagicMock()
    resp.status_code = status_code
    headers = {"content-type": content_type}
    if content_length is not None:
        headers["content-length"] = content_length
    elif body:
        headers["content-length"] = str(len(body))
    resp.headers = headers
    resp.iter_content.return_value = [body[i : i + 1024] for i in range(0, len(body), 1024)] or []
    if peer_ip is not None:
        sock = MagicMock()
        sock.getpeername.return_value = (peer_ip, 443)
        resp.raw = MagicMock()
        resp.raw._connection = MagicMock(sock=sock)
    else:
        resp.raw = None
    resp.__enter__.return_value = resp
    resp.__exit__.return_value = False
    return resp


@pytest.mark.parametrize(
    "blocked_url",
    [
        "http://127.0.0.1/secret.png",
        "http://localhost/secret.png",
        "http://localhost.localdomain/secret.png",
        "http://[::1]/secret.png",
        "http://[::ffff:127.0.0.1]/secret.png",
        "http://10.0.0.5/internal.png",
        "http://172.16.0.10/internal.png",
        "http://192.168.1.1/router.png",
        "http://169.254.169.254/latest/meta-data/",
        "http://100.100.100.200/latest/meta-data/",
        "http://100.64.0.1/cgnat.png",
        "http://[fd00:ec2::254]/latest/meta-data/",
        "http://metadata.google.internal/computeMetadata/v1/",
        "https://service.internal/portrait.png",
        "https://printer.local/portrait.png",
        "https://user:pass@cdn.example.com/portrait.png",
        "https://cdn.example.com:8443/portrait.png",
        "file:///etc/passwd",
        "ftp://cdn.example.com/portrait.png",
    ],
)
def test_validate_public_image_url_blocks_ssrf_targets(blocked_url: str):
    with pytest.raises(ValueError):
        validate_public_image_url(blocked_url)


def test_validate_public_image_url_blocks_private_dns_and_unresolvable():
    # Mixed DNS answer (public + private) must fail closed
    with patch(
        "backend.utils.url_safety.socket.getaddrinfo",
        side_effect=_fake_getaddrinfo(["93.184.216.34", "10.0.0.1"]),
    ):
        with pytest.raises(ValueError, match="non-public"):
            validate_public_image_url("https://dual.example.com/hero.jpg")

    # Unresolvable DNS must fail closed
    with patch(
        "backend.utils.url_safety.socket.getaddrinfo",
        side_effect=socket.gaierror("NXDOMAIN"),
    ):
        with pytest.raises(ValueError, match="could not be resolved"):
            validate_public_image_url("https://nxdomain.invalid/hero.jpg")

    # Clean public IP passes
    with patch(
        "backend.utils.url_safety.socket.getaddrinfo",
        side_effect=_fake_getaddrinfo(["151.101.1.140"]),
    ):
        url = "https://images-wixmp.example.com/f/hero.jpg?token=abc"
        assert validate_public_image_url(url) == url


@pytest.mark.parametrize(
    ("fmt", "mode", "ctype"),
    [
        ("JPEG", "RGB", "image/jpeg"),
        ("PNG", "RGBA", "image/png"),
        ("WEBP", "RGB", "image/webp"),
    ],
)
def test_load_portrait_bytes_fetches_public_external_images_and_normalizes(
    fmt: str, mode: str, ctype: str
):
    raw = _make_image_bytes(fmt=fmt, mode=mode)
    mock_resp = _make_mock_response(content_type=ctype, body=raw)

    with (
        patch(
            "backend.utils.url_safety.socket.getaddrinfo",
            side_effect=_fake_getaddrinfo(["151.101.1.140"]),
        ),
        patch("backend.utils.pdf_exporter.requests.get", return_value=mock_resp) as mock_get,
    ):
        stream = _load_portrait_bytes("https://images-wixmp.example.com/hero.img?token=xyz")

    assert stream is not None
    kwargs = mock_get.call_args.kwargs
    assert kwargs["allow_redirects"] is False
    assert kwargs["stream"] is True

    with Image.open(stream) as normalized:
        assert normalized.size == (48, 64)
        assert normalized.format in ("JPEG", "PNG")


def test_load_portrait_bytes_rejects_redirects_svg_html_oversized_and_rebinding():
    valid_jpg = _make_image_bytes("JPEG")

    with patch(
        "backend.utils.url_safety.socket.getaddrinfo",
        side_effect=_fake_getaddrinfo(["151.101.1.140"]),
    ):
        # 1. HTTP 302 redirect rejected
        with patch(
            "backend.utils.pdf_exporter.requests.get",
            return_value=_make_mock_response(
                status_code=302, content_type="image/jpeg", body=valid_jpg
            ),
        ):
            assert _load_portrait_bytes("https://cdn.example.com/redir.jpg") is None

        # 2. SVG rejected
        with patch(
            "backend.utils.pdf_exporter.requests.get",
            return_value=_make_mock_response(
                content_type="image/svg+xml", body=b"<svg xmlns='http://www.w3.org/2000/svg'/>"
            ),
        ):
            assert _load_portrait_bytes("https://cdn.example.com/icon.svg") is None

        # 3. HTML masquerading as portrait rejected
        with patch(
            "backend.utils.pdf_exporter.requests.get",
            return_value=_make_mock_response(content_type="text/html", body=b"<html>no</html>"),
        ):
            assert _load_portrait_bytes("https://cdn.example.com/not-an-image") is None

        # 4. Bad magic bytes despite image/jpeg Content-Type rejected
        with patch(
            "backend.utils.pdf_exporter.requests.get",
            return_value=_make_mock_response(
                content_type="image/jpeg", body=b"NOT_A_REAL_IMAGE_DATA"
            ),
        ):
            assert _load_portrait_bytes("https://cdn.example.com/fake.jpg") is None

        # 5. Oversized Content-Length rejected before streaming
        with patch(
            "backend.utils.pdf_exporter.requests.get",
            return_value=_make_mock_response(
                content_type="image/jpeg", body=valid_jpg, content_length=str(20 * 1024 * 1024)
            ),
        ):
            assert _load_portrait_bytes("https://cdn.example.com/huge.jpg") is None

        # 6. DNS rebinding to loopback peer IP rejected before body read
        with patch(
            "backend.utils.pdf_exporter.requests.get",
            return_value=_make_mock_response(
                content_type="image/jpeg", body=valid_jpg, peer_ip="127.0.0.1"
            ),
        ):
            assert _load_portrait_bytes("https://rebind.example.com/hero.jpg") is None


@pytest.mark.parametrize("edition", [EDITION_2014, EDITION_2024])
def test_vector_pdf_embeds_external_portrait_for_both_editions(edition: str):
    """Both 2014 and 2024 vector PDF exports must embed SSRF-validated external portraits instead of placeholder."""
    raw = _make_image_bytes("JPEG", size=(120, 160))
    mock_resp = _make_mock_response(content_type="image/jpeg", body=raw)
    char = {
        "char_name": "Ulad Bhor",
        "char_class": "Ranger",
        "char_level": 11,
        "race": "Human",
        "background": "Outlander",
        "dnd_edition": edition,
        "char_portrait": "https://images-wixmp.example.com/f/ulad.jpg?token=ok",
        "stats": {"STR": 12, "DEX": 18, "CON": 14, "INT": 10, "WIS": 16, "CHA": 10},
        "hp_max": 98,
        "ac": 16,
        "proficiency_bonus": 4,
    }

    with (
        patch(
            "backend.utils.url_safety.socket.getaddrinfo",
            side_effect=_fake_getaddrinfo(["151.101.1.140"]),
        ),
        patch("backend.utils.pdf_exporter.requests.get", return_value=mock_resp),
    ):
        pdf_bytes = export_character_to_pdf(char, layout="vector")

    assert pdf_bytes is not None
    assert pdf_bytes.startswith(b"%PDF-")

    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(pdf_bytes))
    assert len(reader.pages) >= 2
    page2_text = reader.pages[1].extract_text() or ""
    assert "[Character Portrait]" not in page2_text
    assert len(list(reader.pages[1].images)) >= 1
