import argparse
import hashlib
import json
import os
import re
import time
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

MEILI_HOST = (os.getenv("MEILI_HOST") or os.getenv("MEILISEARCH_HOST", "http://127.0.0.1:7700")).rstrip("/")
MEILI_KEY = os.getenv("MEILI_KEY") or os.getenv("MEILISEARCH_KEY")
INDEX_NAME = os.getenv("MEILI_INDEX") or os.getenv("MEILISEARCH_INDEX", "docs")
TOC_API_URL = os.getenv("TOC_API_URL", "http://localhost:3000/api/toc")
INDEX_URL = f"{MEILI_HOST}/indexes/{INDEX_NAME}"
LANGUAGE_SUFFIX_RE = re.compile(r"^(?P<slug>.+)\.(?P<lang>en|cz|cs)$", re.IGNORECASE)
BATCH_SIZE = 1000


def request_json(method, url, body=None, *, api_key=None):
    headers = {"Content-Type": "application/json"}
    if api_key is not None:
        headers["Authorization"] = f"Bearer {api_key}"
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(request, timeout=60) as response:
        content = response.read()
        return json.loads(content) if content else None


def http_request(method, url, body=None):
    return request_json(method, url, body, api_key=MEILI_KEY)


def format_md_with_fumadocs(content):
    return request_json("POST", TOC_API_URL, {"payload": content})


def document_slug_and_language(path: Path) -> tuple[str, str]:
    match = LANGUAGE_SUFFIX_RE.fullmatch(path.stem)
    if match:
        language = match.group("lang").lower()
        return match.group("slug"), "cz" if language == "cs" else language
    return path.stem, "en"


def page_key_from_path(path: Path, source_dir: Path) -> str:
    slug, language = document_slug_and_language(path)
    segments = list(path.relative_to(source_dir).parts[:-1])
    if slug != "index":
        segments.append(slug)
    if language != "en":
        segments.insert(0, language)
    return "/" + "/".join(segments)


def create_id(path: Path, source_dir: Path, anchor: str | None = None) -> str:
    base = path.relative_to(source_dir).as_posix()
    if anchor:
        base = f"{base}-{anchor}"
    return hashlib.sha1(base.encode("utf-8")).hexdigest()

def wait_for_task(task_uid: int):
    import time
    deadline = time.time() + 300
    while time.time() < deadline:
        task = http_request("GET", f"{MEILI_HOST}/tasks/{task_uid}")
        if task and task.get("status") in ("succeeded", "failed"):
            if task["status"] == "failed":
                print(f"Meilisearch task failed: {task.get('error')}")
                sys.exit(1)
            return
        time.sleep(0.5)
    print("Timed out waiting for Meilisearch task to finish")
    sys.exit(1)


def update_index_settings():
    task = http_request("PATCH", f"{INDEX_URL}/settings", {
        "filterableAttributes": ["scope", "language"],
        "searchableAttributes": ["pageTitle", "heading", "content"],
        "stopWords": ["the", "a"],
    })
    wait_for_task(task["taskUid"])
    http_request("GET", INDEX_URL)


def create_documents_per_file(content: str, scope: str, language: str, path: Path, source_dir: Path):
    response = format_md_with_fumadocs(content)
    structure = response["structure"]
    page_title = response["title"]
    page_key = page_key_from_path(path, source_dir)
    headings = {item["id"]: item["content"] for item in structure["headings"]}
    documents = []
    used_ids = {}

    blocks = list(structure["contents"])
    covered_headings = {item.get("heading") for item in blocks}
    blocks.extend(
        {"heading": heading_id, "content": "", "searchableContent": ""}
        for heading_id in headings if heading_id not in covered_headings
    )
    if not blocks:
        blocks.append({"content": "", "searchableContent": ""})

    for item in blocks:
        heading_id = item.get("heading")
        anchor = f"{page_key}#{heading_id}" if heading_id is not None else page_key
        base_id = create_id(path, source_dir, anchor)
        counter = used_ids.get(base_id, 0)
        used_ids[base_id] = counter + 1

        searchable_content = item["searchableContent"]
        documents.append({
            "id": f"{base_id}-{counter}" if counter else base_id,
            "url": anchor,
            "rawContent": item["content"] if searchable_content.strip() else "",
            "scope": scope,
            "language": language,
            "heading": headings.get(heading_id, ""),
            "pageTitle": page_title,
            "content": searchable_content,
        })
    return documents


def build_docs(source_dir: Path):
    documents = []

    for path in sorted(source_dir.rglob("*")):
        if path.is_symlink() or not path.is_file() or path.suffix not in (".md", ".mdx"):
            continue

        folders = path.relative_to(source_dir).parts
        scope = folders[0] if len(folders) > 1 else ""
        _, language = document_slug_and_language(path)

        content = path.read_text(encoding="utf-8")
        if not content.strip():
            continue

        documents.extend(create_documents_per_file(
            content, scope, language, path, source_dir
        ))

    return documents

def fetch_all_document_ids() -> set[str]:
    ids = set()
    offset = 0
    while True:
        response = http_request(
            "GET", f"{INDEX_URL}/documents?limit={BATCH_SIZE}&offset={offset}&fields=id"
        )
        results = response["results"]
        ids.update(doc["id"] for doc in results)
        if len(results) < BATCH_SIZE:
            return ids
        offset += BATCH_SIZE


def delete_documents_by_id(ids):
    ids = sorted(ids)
    for start in range(0, len(ids), BATCH_SIZE):
        task = http_request("POST", f"{INDEX_URL}/documents/delete-batch", ids[start:start + BATCH_SIZE])
        wait_for_task(task["taskUid"])


def upload(source_dir: Path):
    documents = build_docs(source_dir)
    if not documents:
        print("No documentation to be uploaded")
        return

    existing_ids = fetch_all_document_ids()
    new_ids = {doc["id"] for doc in documents}
    print(f"Uploading {len(documents)} documents to index '{INDEX_NAME}'"
          f" (index currently holds {len(existing_ids)})")
    task = http_request("POST", f"{INDEX_URL}/documents", documents)
    wait_for_task(task["taskUid"])

    stale_ids = existing_ids - new_ids
    if stale_ids:
        print(f"Removing {len(stale_ids)} documents no longer present in the repository")
        delete_documents_by_id(stale_ids)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source_dir", nargs="?", type=Path, default=Path("./content/docs"))
    source_dir = parser.parse_args().source_dir.resolve()
    if not source_dir.is_dir():
        parser.error(f"Documentation directory does not exist: {source_dir}")
    if not MEILI_KEY:
        parser.error("Set MEILI_KEY or MEILISEARCH_KEY for a remote Meilisearch instance")
    try:
        update_index_settings()
        upload(source_dir)
    except (OSError, ValueError, KeyError, TypeError, RuntimeError) as error:
        parser.exit(1, f"Index synchronization failed: {error}\n")


if __name__ == "__main__":
    main()
