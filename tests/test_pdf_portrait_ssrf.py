import http.server
import io
import os
import socket
import threading
import time
import uuid
from unittest.mock import MagicMock, patch

import pytest
import requests
from PIL import Image

from backend.core.constants import EDITION_2014, EDITION_2024
from backend.utils.pdf_exporter import (
    PORTRAIT_DIR,
    _extract_peer_ip,
    _fetch_pinned_portrait_bytes,
    _is_local_app_portrait_host,
    _load_portrait_bytes,
    _normalize_portrait_image_bytes,
    _PinnedIPHTTPAdapter,
    _select_pinned_ip_candidates,
    create_image_overlay,
    export_character_to_pdf,
)
from backend.utils.url_safety import resolve_public_image_url, validate_public_image_url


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
    chunks: list[bytes] | None = None,
):
    resp = MagicMock()
    resp.status_code = status_code
    headers = {"content-type": content_type}
    if content_length is not None:
        headers["content-length"] = content_length
    elif body:
        headers["content-length"] = str(len(body))
    resp.headers = headers

    chunk_list = (
        list(chunks)
        if chunks is not None
        else [body[i : i + 1024] for i in range(0, len(body), 1024)]
    )
    chunk_iter = iter(chunk_list)

    raw = MagicMock()
    raw.read1.side_effect = lambda amt=65536, decode_content=True: next(chunk_iter, b"")
    if peer_ip is not None:
        sock = MagicMock()
        sock.getpeername.return_value = (peer_ip, 443)
        raw._connection = MagicMock(sock=sock)
    else:
        raw._connection = None
        raw._fp = None
    resp.raw = raw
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
        "https://a..b/img.png",
    ],
)
def test_validate_public_image_url_blocks_ssrf_targets_and_invalid_idna(blocked_url: str):
    with pytest.raises(ValueError):
        validate_public_image_url(blocked_url)


def test_resolve_public_image_url_blocks_private_dns_and_returns_deduped_ips():
    # Mixed DNS answer (public + private) must fail closed
    with patch(
        "backend.utils.url_safety.socket.getaddrinfo",
        side_effect=_fake_getaddrinfo(["93.184.216.34", "10.0.0.1"]),
    ):
        with pytest.raises(ValueError, match="non-public"):
            resolve_public_image_url("https://dual.example.com/hero.jpg")

    # Unresolvable DNS must fail closed
    with patch(
        "backend.utils.url_safety.socket.getaddrinfo",
        side_effect=socket.gaierror("NXDOMAIN"),
    ):
        with pytest.raises(ValueError, match="could not be resolved"):
            resolve_public_image_url("https://nxdomain.invalid/hero.jpg")

    # Clean public IPs returned deduplicated in order
    with patch(
        "backend.utils.url_safety.socket.getaddrinfo",
        side_effect=_fake_getaddrinfo(["151.101.1.140", "151.101.1.140", "151.101.65.140"]),
    ):
        url = "https://images-wixmp.example.com/f/hero.jpg?token=abc"
        cleaned, ips = resolve_public_image_url(url)
        assert cleaned == url
        assert ips == ["151.101.1.140", "151.101.65.140"]


def test_pinned_ip_adapter_pins_ip_preserves_host_and_ignores_proxies():
    """Real local http.server verifies IP pinning, origin-form request_url, Host header, proxy bypass, and Connection: close peer IP."""
    seen: dict[str, str | None] = {}

    class _Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            seen["path"] = self.path
            seen["host"] = self.headers.get("Host")
            seen["accept_encoding"] = self.headers.get("Accept-Encoding")
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Connection", "close")
            body = _make_image_bytes("JPEG")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), _Handler)
    port = srv.server_port
    thread = threading.Thread(target=srv.handle_request, daemon=True)
    thread.start()
    try:
        with requests.Session() as session:
            session.trust_env = False
            adapter = _PinnedIPHTTPAdapter("127.0.0.1", "pinned-cdn.invalid")
            session.mount("http://", adapter)
            # Even with malicious proxy configured, adapter ignores proxies, sends origin-form path, and connects to pinned IP
            with session.get(
                f"http://pinned-cdn.invalid:{port}/hero.jpg",
                headers={
                    "Host": f"pinned-cdn.invalid:{port}",
                    "Accept-Encoding": "identity",
                },
                proxies={"http": "http://127.0.0.1:1"},
                timeout=(5, 10),
                allow_redirects=False,
                stream=True,
            ) as resp:
                assert resp.status_code == 200
                assert _extract_peer_ip(resp) == "127.0.0.1"
                assert resp.content.startswith(b"\xff\xd8\xff")
        assert seen["path"] == "/hero.jpg"
        assert seen["host"] == f"pinned-cdn.invalid:{port}"
        assert seen["accept_encoding"] == "identity"
    finally:
        thread.join(timeout=2)
        srv.server_close()


@pytest.mark.parametrize("pinned_ip", ["151.101.1.140", "2606:4700::6810:b251"])
def test_pinned_ip_adapter_https_tls_sni_and_assert_hostname(pinned_ip: str):
    """Directly exercises HTTPS TLS SNI (server_hostname) & cert hostname (assert_hostname) for IPv4 & IPv6."""
    adapter = _PinnedIPHTTPAdapter(pinned_ip, "cdn.example.com")
    prep = requests.Request("GET", "https://cdn.example.com/hero.png").prepare()
    pool = adapter.get_connection_with_tls_context(
        prep, verify=True, proxies={"https": "http://127.0.0.1:8080"}
    )
    try:
        assert pool.host == pinned_ip
        assert pool.assert_hostname == "cdn.example.com"
        conn = pool._new_conn()
        assert conn.server_hostname == "cdn.example.com"
        assert adapter.request_url(prep, proxies={"https": "http://127.0.0.1:8080"}) == "/hero.png"
    finally:
        pool.close()
        adapter.close()


@pytest.mark.parametrize("chunked", [False, True])
def test_slow_read_drip_server_aborts_within_wall_clock_deadline(chunked: bool, monkeypatch):
    """Real local slow-drip TCP server (Content-Length & chunked) aborts strictly at the wall-clock deadline."""
    import backend.utils.pdf_exporter as pdf_exp

    monkeypatch.setattr(pdf_exp, "_PORTRAIT_TOTAL_DEADLINE_SECONDS", 0.8)
    monkeypatch.setattr(pdf_exp, "_PORTRAIT_CONNECT_TIMEOUT", 2.0)
    monkeypatch.setattr(pdf_exp, "_PORTRAIT_READ_TIMEOUT", 2.0)

    server_hit = threading.Event()

    def _slow_drip(srv_sock: socket.socket):
        try:
            conn, _ = srv_sock.accept()
        except OSError:
            return
        with conn:
            try:
                conn.recv(4096)
                server_hit.set()
                if chunked:
                    conn.sendall(
                        b"HTTP/1.1 200 OK\r\n"
                        b"Content-Type: image/jpeg\r\n"
                        b"Transfer-Encoding: chunked\r\n"
                        b"Connection: close\r\n\r\n"
                    )
                    for _ in range(25):
                        conn.sendall(b"1\r\nA\r\n")
                        time.sleep(0.2)
                    conn.sendall(b"0\r\n\r\n")
                else:
                    conn.sendall(
                        b"HTTP/1.1 200 OK\r\n"
                        b"Content-Type: image/jpeg\r\n"
                        b"Content-Length: 25\r\n"
                        b"Connection: close\r\n\r\n"
                    )
                    for _ in range(25):
                        conn.sendall(b"A")
                        time.sleep(0.2)
            except OSError:
                pass

    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(("127.0.0.1", 0))
    srv.listen(1)
    port = srv.getsockname()[1]
    thread = threading.Thread(target=_slow_drip, args=(srv,), daemon=True)
    thread.start()

    try:
        t0 = time.monotonic()
        # Allow 127.0.0.1 peer IP only inside this slow-drip harness so streaming actually executes
        with patch("backend.utils.url_safety.is_public_routable_ip", return_value=True):
            result = _fetch_pinned_portrait_bytes(
                f"http://slow.example.invalid:{port}/drip.jpg",
                f"slow.example.invalid:{port}",
                "slow.example.invalid",
                ["127.0.0.1"],
            )
        elapsed = time.monotonic() - t0
        assert server_hit.is_set(), "Slow-drip server must have received the HTTP request"
        assert result is None
        assert elapsed < 2.0, f"Slow-read drip hung past deadline: {elapsed:.2f}s"
    finally:
        srv.close()


def test_gzip_fcomment_slow_drip_rejected_immediately(monkeypatch):
    """Servers ignoring Accept-Encoding: identity and returning Content-Encoding: gzip must be rejected before body read."""
    import backend.utils.pdf_exporter as pdf_exp

    monkeypatch.setattr(pdf_exp, "_PORTRAIT_TOTAL_DEADLINE_SECONDS", 1.5)
    monkeypatch.setattr(pdf_exp, "_PORTRAIT_CONNECT_TIMEOUT", 2.0)
    monkeypatch.setattr(pdf_exp, "_PORTRAIT_READ_TIMEOUT", 2.0)

    def _gzip_fcomment_drip(srv_sock: socket.socket):
        try:
            conn, _ = srv_sock.accept()
        except OSError:
            return
        with conn:
            try:
                conn.recv(4096)
                conn.sendall(
                    b"HTTP/1.1 200 OK\r\n"
                    b"Content-Type: image/jpeg\r\n"
                    b"Content-Encoding: gzip\r\n"
                    b"Connection: close\r\n\r\n"
                    b"\x1f\x8b\x08\x10\x00\x00\x00\x00\x00\x03"
                )
                for _ in range(15):
                    conn.sendall(b"A")
                    time.sleep(0.2)
            except OSError:
                pass

    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(("127.0.0.1", 0))
    srv.listen(1)
    port = srv.getsockname()[1]
    thread = threading.Thread(target=_gzip_fcomment_drip, args=(srv,), daemon=True)
    thread.start()

    try:
        t0 = time.monotonic()
        with patch("backend.utils.url_safety.is_public_routable_ip", return_value=True):
            result = _fetch_pinned_portrait_bytes(
                f"http://gzip.example.invalid:{port}/drip.jpg",
                f"gzip.example.invalid:{port}",
                "gzip.example.invalid",
                ["127.0.0.1"],
            )
        elapsed = time.monotonic() - t0
        assert result is None
        assert elapsed < 0.8, f"gzip response was not rejected before streaming: {elapsed:.2f}s"
    finally:
        srv.close()


def test_valid_chunked_portrait_downloads_and_normalizes():
    """Valid Transfer-Encoding: chunked raster images must stream and normalize cleanly via raw.read1(decode_content=False)."""
    payload = _make_image_bytes("JPEG", size=(64, 80))

    def _chunked_server(srv_sock: socket.socket):
        try:
            conn, _ = srv_sock.accept()
        except OSError:
            return
        with conn:
            try:
                conn.recv(4096)
                conn.sendall(
                    b"HTTP/1.1 200 OK\r\n"
                    b"Content-Type: image/jpeg\r\n"
                    b"Transfer-Encoding: chunked\r\n"
                    b"Connection: close\r\n\r\n"
                )
                for i in range(0, len(payload), 256):
                    part = payload[i : i + 256]
                    conn.sendall(f"{len(part):x}\r\n".encode() + part + b"\r\n")
                conn.sendall(b"0\r\n\r\n")
            except OSError:
                pass

    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(("127.0.0.1", 0))
    srv.listen(1)
    port = srv.getsockname()[1]
    thread = threading.Thread(target=_chunked_server, args=(srv,), daemon=True)
    thread.start()

    try:
        with patch("backend.utils.url_safety.is_public_routable_ip", return_value=True):
            stream = _fetch_pinned_portrait_bytes(
                f"http://chunked.example.invalid:{port}/hero.jpg",
                f"chunked.example.invalid:{port}",
                "chunked.example.invalid",
                ["127.0.0.1"],
            )
        assert stream is not None
        with Image.open(stream) as img:
            assert img.size == (64, 80)
    finally:
        thread.join(timeout=2)
        srv.close()


def test_ssl_error_aborts_immediately_without_retrying_other_ips():
    """TLS verification failures (SSLError) must abort immediately without retrying remaining pinned IPs."""
    calls: list[str] = []

    def _raise_ssl(self, url, **kwargs):
        calls.append(self.adapters["https://"]._pinned_ip)
        raise requests.exceptions.SSLError("certificate verify failed")

    with (
        patch(
            "backend.utils.url_safety.socket.getaddrinfo",
            side_effect=_fake_getaddrinfo(["151.101.1.140", "151.101.65.140"]),
        ),
        patch.object(requests.Session, "get", _raise_ssl),
    ):
        assert _load_portrait_bytes("https://badcert.example.com/hero.jpg") is None

    assert calls == ["151.101.1.140"]


def test_local_app_portrait_host_recognizes_configured_frontend_url(monkeypatch):
    from server.config import settings

    monkeypatch.setattr(settings, "FRONTEND_URL", "https://forge.mytabletop.org:8443/app")
    assert _is_local_app_portrait_host("localhost") is True
    assert _is_local_app_portrait_host("127.0.0.1") is True
    assert _is_local_app_portrait_host("forge.mytabletop.org") is True
    assert _is_local_app_portrait_host("cdn.example.com") is False


def test_create_image_overlay_redacts_query_tokens_and_skips_uppercase_data_uri(caplog):
    """Failure warnings must strip query tokens and skip whitespace/uppercase data: URIs silently."""
    with caplog.at_level("WARNING"):
        assert create_image_overlay("  DATA:image/png;base64,AAAA  ") is None
        assert caplog.text == ""

        with patch(
            "backend.utils.url_safety.socket.getaddrinfo",
            side_effect=socket.gaierror("NXDOMAIN"),
        ):
            assert (
                create_image_overlay("https://signed.example.com/hero.jpg?token=SUPER_SECRET_999")
                is None
            )
            assert (
                create_image_overlay("https://alice:TOP_SECRET_PW@cdn.example.com/hero.jpg") is None
            )

    assert "SUPER_SECRET_999" not in caplog.text
    assert "TOP_SECRET_PW" not in caplog.text
    assert "signed.example.com" in caplog.text
    assert "cdn.example.com" in caplog.text


def test_dual_stack_ipv4_fallback_when_ipv6_unreachable():
    """Dual-stack CDNs returning 4+ AAAA records before A must still attempt IPv4 and succeed if IPv6 fails."""
    dns_ips = [
        "2606:4700::1",
        "2606:4700::2",
        "2606:4700::3",
        "2606:4700::4",
        "151.101.1.140",
    ]
    ordered = _select_pinned_ip_candidates(dns_ips, limit=4)
    assert "151.101.1.140" in ordered
    assert ordered[0] == "151.101.1.140"

    # Also prove ConnectionError on IPv6 falls back cleanly to IPv4 when IPv6 is attempted first
    raw = _make_image_bytes("JPEG")
    attempted_ips: list[str] = []

    def _fake_session_get(self, url, **kwargs):
        adapter = self.adapters.get("https://")
        attempted_ips.append(adapter._pinned_ip)
        if ":" in adapter._pinned_ip:
            raise requests.ConnectionError("Network is unreachable (IPv6)")
        return _make_mock_response(content_type="image/jpeg", body=raw)

    with (
        patch(
            "backend.utils.url_safety.socket.getaddrinfo",
            side_effect=_fake_getaddrinfo(dns_ips),
        ),
        patch(
            "backend.utils.pdf_exporter._select_pinned_ip_candidates",
            return_value=["2606:4700::1", "151.101.1.140"],
        ),
        patch.object(requests.Session, "get", _fake_session_get),
    ):
        stream = _load_portrait_bytes("https://dualstack.example.com/hero.jpg")

    assert stream is not None
    assert attempted_ips == ["2606:4700::1", "151.101.1.140"]


@pytest.mark.parametrize(
    ("fmt", "mode", "ctype"),
    [
        ("JPEG", "RGB", "image/jpeg"),
        ("PNG", "RGBA", "image/png"),
        ("WEBP", "RGB", "image/webp"),
    ],
)
def test_load_portrait_bytes_uses_pinned_session_and_normalizes(fmt: str, mode: str, ctype: str):
    raw = _make_image_bytes(fmt=fmt, mode=mode)
    mock_resp = _make_mock_response(content_type=ctype, body=raw)
    captured_trust_env: list[bool] = []
    captured_mounts: list[tuple[str, object]] = []
    captured_kwargs: list[dict] = []

    def _fake_session_get(self, url, **kwargs):
        captured_trust_env.append(self.trust_env)
        captured_mounts.extend(list(self.adapters.items()))
        captured_kwargs.append(kwargs)
        return mock_resp

    with (
        patch(
            "backend.utils.url_safety.socket.getaddrinfo",
            side_effect=_fake_getaddrinfo(["151.101.1.140"]),
        ),
        patch.object(requests.Session, "get", _fake_session_get),
    ):
        stream = _load_portrait_bytes("  https://images-wixmp.example.com/hero.img?token=xyz  ")

    assert stream is not None
    assert captured_trust_env == [False]
    assert captured_kwargs[0]["allow_redirects"] is False
    assert captured_kwargs[0]["stream"] is True
    assert captured_kwargs[0]["headers"]["Host"] == "images-wixmp.example.com"
    assert captured_kwargs[0]["headers"]["Accept-Encoding"] == "identity"
    https_adapter = dict(captured_mounts).get("https://")
    assert isinstance(https_adapter, _PinnedIPHTTPAdapter)
    assert https_adapter._pinned_ip == "151.101.1.140"
    assert https_adapter._original_host == "images-wixmp.example.com"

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
        with patch.object(
            requests.Session,
            "get",
            return_value=_make_mock_response(
                status_code=302, content_type="image/jpeg", body=valid_jpg
            ),
        ):
            assert _load_portrait_bytes("https://cdn.example.com/redir.jpg") is None

        # 2. SVG rejected
        with patch.object(
            requests.Session,
            "get",
            return_value=_make_mock_response(
                content_type="image/svg+xml",
                body=b"<svg xmlns='http://www.w3.org/2000/svg'/>",
            ),
        ):
            assert _load_portrait_bytes("https://cdn.example.com/icon.svg") is None

        # 3. HTML masquerading as portrait rejected
        with patch.object(
            requests.Session,
            "get",
            return_value=_make_mock_response(content_type="text/html", body=b"<html>no</html>"),
        ):
            assert _load_portrait_bytes("https://cdn.example.com/not-an-image") is None

        # 4. Bad magic bytes despite image/jpeg Content-Type rejected
        with patch.object(
            requests.Session,
            "get",
            return_value=_make_mock_response(
                content_type="image/jpeg", body=b"NOT_A_REAL_IMAGE_DATA"
            ),
        ):
            assert _load_portrait_bytes("https://cdn.example.com/fake.jpg") is None

        # 5. Oversized Content-Length (with whitespace) rejected before streaming
        with patch.object(
            requests.Session,
            "get",
            return_value=_make_mock_response(
                content_type="image/jpeg",
                body=valid_jpg,
                content_length=f"  {20 * 1024 * 1024}  ",
            ),
        ):
            assert _load_portrait_bytes("https://cdn.example.com/huge.jpg") is None

        # 6. Defense-in-depth non-public peer IP rejected
        with patch.object(
            requests.Session,
            "get",
            return_value=_make_mock_response(
                content_type="image/jpeg", body=valid_jpg, peer_ip="127.0.0.1"
            ),
        ):
            assert _load_portrait_bytes("https://rebind.example.com/hero.jpg") is None


def test_external_and_protocol_relative_portraits_never_shadow_local_portrait_dir():
    """Neither https://cdn.example.com/portraits/<name> nor //cdn.example.com/portraits/<name> may read local PORTRAIT_DIR."""
    os.makedirs(PORTRAIT_DIR, exist_ok=True)
    local_fname = f"shadow_collision_{uuid.uuid4().hex}.png"
    local_path = os.path.join(PORTRAIT_DIR, local_fname)
    Image.new("RGB", (20, 20), color=(255, 0, 0)).save(local_path, format="PNG")

    try:
        # 1. Protocol-relative URL must be rejected outright without touching local disk
        assert _load_portrait_bytes(f"//cdn.example.com/portraits/{local_fname}") is None

        # 2. External CDN returning 404 must return None (NOT fall back to local disk file!)
        with (
            patch(
                "backend.utils.url_safety.socket.getaddrinfo",
                side_effect=_fake_getaddrinfo(["151.101.1.140"]),
            ),
            patch.object(
                requests.Session,
                "get",
                return_value=_make_mock_response(status_code=404, content_type="text/plain"),
            ) as mock_get,
        ):
            res = _load_portrait_bytes(f"https://cdn.example.com/portraits/{local_fname}")
            assert res is None
            assert mock_get.called
    finally:
        if os.path.exists(local_path):
            os.remove(local_path)


def test_normalize_portrait_image_bytes_rejects_oversized_pixel_dimensions():
    """Images exceeding _MAX_PORTRAIT_PIXELS (25 MP) are rejected before pixel decoding."""
    fake_img = MagicMock()
    fake_img.width = 6000
    fake_img.height = 5000  # 30,000,000 > 25,000,000
    fake_img.__enter__.return_value = fake_img
    fake_img.__exit__.return_value = False

    with patch("PIL.Image.open", return_value=fake_img):
        assert _normalize_portrait_image_bytes(b"\x89PNG\r\n\x1a\nfakepng") is None


def test_fillable_overlay_embeds_external_portrait():
    """create_image_overlay (used by layout='fillable') embeds validated external portraits."""
    raw = _make_image_bytes("PNG", mode="RGBA", size=(64, 64))
    with (
        patch(
            "backend.utils.url_safety.socket.getaddrinfo",
            side_effect=_fake_getaddrinfo(["151.101.1.140"]),
        ),
        patch.object(
            requests.Session,
            "get",
            return_value=_make_mock_response(content_type="image/png", body=raw),
        ),
    ):
        overlay = create_image_overlay("https://images-wixmp.example.com/f/ulad.png")

    assert overlay is not None
    assert isinstance(overlay, io.BytesIO)
    assert overlay.getvalue().startswith(b"%PDF-")


@pytest.mark.parametrize("edition", [EDITION_2014, EDITION_2024])
def test_vector_pdf_embeds_external_portrait_for_both_editions(edition: str):
    """Both 2014 and 2024 vector PDF exports must embed IP-pinned external portraits instead of placeholder."""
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
        patch.object(requests.Session, "get", return_value=mock_resp),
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
