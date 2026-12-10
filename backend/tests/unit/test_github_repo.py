"""Unit tests for GitHub URL parsing, file filtering, and repository text extraction."""

from __future__ import annotations

import base64

import httpx
import pytest

from app.core.config import settings
from app.services.extractors import github_repo
from app.services.extractors.github_repo import GitHubRepoExtractor


@pytest.mark.parametrize(
    ("url", "expected"),
    [
        (
            "https://github.com/kennethreitz/setup.py",
            ("kennethreitz", "setup.py", "HEAD", None),
        ),
        (
            "https://github.com/acme/widget.git/",
            ("acme", "widget", "HEAD", None),
        ),
        (
            "https://github.com/acme/widget/tree/develop/pkg/src",
            ("acme", "widget", "develop", "pkg/src"),
        ),
        (
            "https://github.com/acme/widget/blob/main/README.md",
            ("acme", "widget", "main", "README.md"),
        ),
        (
            "https://www.github.com/acme/widget?tab=readme#files",
            ("acme", "widget", "HEAD", None),
        ),
        (
            "https://github.com/acme/widget/blob/main/README.md?plain=1",
            ("acme", "widget", "main", "README.md"),
        ),
    ],
)
def test_parse_github_url(url, expected):
    assert github_repo._parse_github_url(url) == expected


def test_parse_github_url_rejects_owner_only():
    with pytest.raises(ValueError, match="Cannot parse GitHub URL"):
        github_repo._parse_github_url("https://github.com/only-owner")


def test_text_and_skip_filters():
    assert github_repo._is_text_file("src/app.py", 120) is True
    assert github_repo._is_text_file("README", 80) is True
    assert github_repo._is_text_file("Dockerfile", 40) is True
    assert github_repo._is_text_file("assets/logo.png", 80) is False
    assert github_repo._is_text_file("src/huge.py", github_repo.MAX_FILE_BYTES + 1) is False
    assert github_repo._is_text_file("src/unknown.py", None) is False
    assert github_repo._is_skipped_path("node_modules/left-pad/index.js") is True
    assert github_repo._is_skipped_path("src/app.py") is False


def test_extractor_adds_bearer_token_only_when_configured(monkeypatch):
    monkeypatch.setattr(settings, "GITHUB_TOKEN", "")
    assert "Authorization" not in GitHubRepoExtractor()._headers

    monkeypatch.setattr(settings, "GITHUB_TOKEN", "ghp_test_token")
    authed = GitHubRepoExtractor()
    assert authed._headers["Authorization"] == "Bearer ghp_test_token"
    assert authed._headers["User-Agent"] == "AIResearchWorkspace/1.0"


def _install_github(monkeypatch, handler):
    real = httpx.AsyncClient

    def factory(**kwargs):
        return real(transport=httpx.MockTransport(handler), **kwargs)

    monkeypatch.setattr(github_repo.httpx, "AsyncClient", factory)


def _json(status: int, payload: dict) -> httpx.Response:
    return httpx.Response(status, json=payload)


def _blob(text: str) -> httpx.Response:
    return _json(
        200,
        {
            "encoding": "base64",
            "content": base64.b64encode(text.encode()).decode(),
        },
    )


async def test_extract_resolves_default_branch_and_concatenates_text_files(monkeypatch):
    monkeypatch.setattr(settings, "GITHUB_TOKEN", "")
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        url = str(request.url)
        if url.endswith("/repos/acme/widget"):
            return _json(200, {"default_branch": "main"})
        if "/git/trees/main" in url:
            return _json(
                200,
                {
                    "tree": [
                        {"type": "blob", "path": "README.md", "size": 32, "sha": "sha-readme"},
                        {"type": "blob", "path": "src/app.py", "size": 40, "sha": "sha-app"},
                        {"type": "blob", "path": "logo.png", "size": 20, "sha": "sha-png"},
                        {
                            "type": "blob",
                            "path": "node_modules/pkg/index.js",
                            "size": 20,
                            "sha": "sha-nm",
                        },
                        {"type": "tree", "path": "src", "size": 0, "sha": "sha-tree"},
                        {"type": "blob", "path": "src/unknown.py", "size": None, "sha": "sha-null"},
                    ]
                },
            )
        if url.endswith("/git/blobs/sha-readme"):
            return _blob("# Widget\n\nHybrid retrieval.\x00")
        if url.endswith("/git/blobs/sha-app"):
            return _blob("def main():\n    return 'pgvector'\n")
        raise AssertionError(f"unexpected request {url}")

    _install_github(monkeypatch, handler)
    result = await GitHubRepoExtractor().extract("https://github.com/acme/widget")

    assert result["metadata"]["repo"] == "acme/widget"
    assert result["metadata"]["ref"] == "main"
    assert result["metadata"]["files_fetched"] == 2
    assert result["metadata"]["extractor"] == "GitHubRepoExtractor"
    assert "### FILE: README.md" in result["text"]
    assert "Hybrid retrieval." in result["text"]
    assert "\x00" not in result["text"]
    assert "### FILE: src/app.py" in result["text"]
    assert "logo.png" not in result["text"]
    assert "node_modules" not in result["text"]
    assert any(url.endswith("/repos/acme/widget") for url in seen)


async def test_extract_limits_blob_urls_to_the_requested_subpath(monkeypatch):
    monkeypatch.setattr(settings, "GITHUB_TOKEN", "")

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "/git/trees/main" in url:
            return _json(
                200,
                {
                    "tree": [
                        {"type": "blob", "path": "README.md", "size": 12, "sha": "sha-readme"},
                        {"type": "blob", "path": "docs/guide.md", "size": 12, "sha": "sha-guide"},
                    ]
                },
            )
        if url.endswith("/git/blobs/sha-readme"):
            return _blob("Read me.")
        raise AssertionError(f"unexpected request {url}")

    _install_github(monkeypatch, handler)
    result = await GitHubRepoExtractor().extract(
        "https://github.com/acme/widget/blob/main/README.md"
    )
    assert result["metadata"]["files_fetched"] == 1
    assert result["metadata"]["ref"] == "main"
    assert "Read me." in result["text"]
    assert "guide.md" not in result["text"]


async def test_extract_reports_tree_failure_and_bad_urls(monkeypatch):
    monkeypatch.setattr(settings, "GITHUB_TOKEN", "")

    def handler(request: httpx.Request) -> httpx.Response:
        if str(request.url).endswith("/repos/acme/private"):
            return _json(200, {"default_branch": "main"})
        return httpx.Response(404, json={"message": "Not Found"})

    _install_github(monkeypatch, handler)
    missing = await GitHubRepoExtractor().extract("https://github.com/acme/private")
    assert missing["metadata"]["files_fetched"] == 0
    assert missing["text"] == ""
    assert "Couldn't read acme/private" in missing["metadata"]["error"]

    bad = await GitHubRepoExtractor().extract("https://github.com/only-owner")
    assert bad["metadata"]["files_fetched"] == 0
    assert "Cannot parse GitHub URL" in bad["metadata"]["error"]
    assert bad["text"] == ""


async def test_extract_explains_when_every_blob_is_filtered_out(monkeypatch):
    monkeypatch.setattr(settings, "GITHUB_TOKEN", "")

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url.endswith("/repos/acme/binaries"):
            return _json(200, {"default_branch": "main"})
        if "/git/trees/main" in url:
            return _json(
                200,
                {"tree": [{"type": "blob", "path": "logo.png", "size": 10, "sha": "sha-png"}]},
            )
        raise AssertionError(url)

    _install_github(monkeypatch, handler)
    result = await GitHubRepoExtractor().extract("https://github.com/acme/binaries")
    assert result["metadata"]["files_fetched"] == 0
    assert result["text"] == ""
    assert "no text files" in result["metadata"]["error"]
