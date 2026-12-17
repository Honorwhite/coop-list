#!/usr/bin/env python3
"""
Local development server for Co-op Vault + IGDB proxy + SteamRIP sync helper.
Serves static files AND proxies:
  - POST /api/igdb          -> IGDB v4 (games, multiquery, genres)
  - POST /api/sync-steamrip -> Attempts to fetch steamrip.com/games-list-page/
                               and extract '+ Co-op' entries; reports Cloudflare block cleanly.

Reads IGDB_CLIENT_ID and IGDB_CLIENT_SECRET from environment or .env.local.

Usage:
    python3 dev-server.py
Then open http://127.0.0.1:8088
"""
import html as html_lib
import http.server
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request

PORT = int(os.environ.get("PORT", "8088"))
ALLOWED_ENDPOINTS = {"games", "multiquery", "genres", "search"}
STEAMRIP_URL = "https://steamrip.com/games-list-page/"


def load_env_local():
    env_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env.local")
    if os.path.exists(env_path):
        with open(env_path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


load_env_local()
_token_cache = {"token": "", "expires_at": 0.0}


def get_twitch_token():
    if _token_cache["token"] and time.time() < _token_cache["expires_at"] - 60:
        return _token_cache["token"]
    cid = os.environ.get("IGDB_CLIENT_ID", "")
    sec = os.environ.get("IGDB_CLIENT_SECRET", "")
    if not cid or not sec:
        raise RuntimeError("IGDB_CLIENT_ID / IGDB_CLIENT_SECRET .env.local içinde tanımlı değil")
    url = "https://id.twitch.tv/oauth2/token?" + urllib.parse.urlencode({
        "client_id": cid,
        "client_secret": sec,
        "grant_type": "client_credentials",
    })
    req = urllib.request.Request(url, method="POST")
    with urllib.request.urlopen(req, timeout=12) as r:
        data = json.loads(r.read().decode("utf-8"))
    _token_cache["token"] = data["access_token"]
    _token_cache["expires_at"] = time.time() + float(data.get("expires_in", 3600))
    return _token_cache["token"]


def parse_steamrip_coop_html(raw_html):
    """Extract all anchor tags whose text contains '+ Co-op' or '+Co-op'."""
    entries = []
    seen = set()
    for m in re.finditer(r'<a\s+[^>]*href=["\']([^"\']+)["\'][^>]*>(.*?)</a>', raw_html, re.I | re.S):
        href = html_lib.unescape(m.group(1)).strip()
        text = re.sub(r"<[^>]+>", "", m.group(2))
        text = html_lib.unescape(text).strip()
        if not re.search(r"\+\s*co-?op", text, re.I):
            continue
        # Clean title: strip trailing (+ Co-op / + Online / Free Download / etc.)
        title = re.sub(r"\s*\([^)]*co-?op[^)]*\)", "", text, flags=re.I)
        title = re.sub(r"\s*\+\s*(co-?op|online|multiplayer|dlc[s]?|all dlc[s]?).*$", "", title, flags=re.I)
        title = re.sub(r"\s*free\s*download.*$", "", title, flags=re.I)
        title = re.sub(r"\s+", " ", title).strip(" -–—|:")
        if not title:
            continue
        key = title.lower()
        if key in seen:
            continue
        seen.add(key)
        if href.startswith("/"):
            href = "https://steamrip.com" + href
        entries.append({"title": title, "steamrip_url": href})
    return entries


class CoopVaultHandler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "content-type, authorization, apikey")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        super().end_headers()

    def do_OPTIONS(self):
        self.send_response(200)
        self.end_headers()

    def do_POST(self):
        if self.path == "/api/igdb":
            self._handle_igdb()
        elif self.path == "/api/sync-steamrip":
            self._handle_sync_steamrip()
        else:
            self._json(404, {"error": "Not found"})

    def _handle_igdb(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8")
            payload = json.loads(raw or "{}")
            endpoint = str(payload.get("endpoint", "games")).lstrip("/")
            query = str(payload.get("query", ""))
            if endpoint not in ALLOWED_ENDPOINTS:
                self._json(400, {"error": "Unsupported IGDB endpoint"})
                return

            cid = os.environ.get("IGDB_CLIENT_ID", "")
            token = get_twitch_token()
            req = urllib.request.Request(
                f"https://api.igdb.com/v4/{endpoint}",
                data=query.encode("utf-8"),
                method="POST",
                headers={
                    "Client-ID": cid,
                    "Authorization": f"Bearer {token}",
                    "Accept": "application/json",
                    "Content-Type": "text/plain",
                },
            )
            with urllib.request.urlopen(req, timeout=15) as resp:
                body = resp.read()
                self.send_response(resp.status)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)
        except urllib.error.HTTPError as e:
            body = e.read()
            self.send_response(e.code)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
        except Exception as e:
            self._json(500, {"error": str(e)})

    def _handle_sync_steamrip(self):
        try:
            req = urllib.request.Request(
                STEAMRIP_URL,
                headers={
                    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
                    "Accept": "text/html,application/xhtml+xml",
                },
            )
            with urllib.request.urlopen(req, timeout=12) as resp:
                body = resp.read().decode("utf-8", errors="ignore")
                if "challenges.cloudflare.com" in body or "<title>Just a moment...</title>" in body:
                    self._json(200, {"blocked": True, "reason": "cloudflare", "entries": []})
                    return
                entries = parse_steamrip_coop_html(body)
                self._json(200, {"blocked": False, "entries": entries})
        except urllib.error.HTTPError as e:
            if e.code in (403, 503):
                self._json(200, {"blocked": True, "reason": "cloudflare", "entries": []})
            else:
                self._json(502, {"blocked": False, "error": f"HTTP {e.code}"})
        except Exception as e:
            self._json(502, {"blocked": False, "error": str(e)})

    def _json(self, code, obj):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.end_headers()
        self.wfile.write(data)


if __name__ == "__main__":
    os.chdir(os.path.dirname(os.path.abspath(__file__)))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), CoopVaultHandler)
    print(f"Co-op Vault dev server running at http://127.0.0.1:{PORT}")
    server.serve_forever()
