#!/usr/bin/env python3
"""High-precision PII guard for private-to-public fork publication.

Reports path, line and detector label only; never the matched text. The guard
combines exact private patterns supplied at runtime with built-in contextual
PII detectors. It scans the checked-out tree for exact/high-confidence hits and,
when given a commit range, scans added lines in every commit so a value removed
before the branch tip is still caught.
"""
import argparse
import json
import os
import re
import subprocess
import sys

HUNK_RE = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@")
EMAIL_RE = re.compile(r"\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b", re.I)
PHONE_RE = re.compile(r"(?<!\d)(?:\+27[ -]?[6-8][0-9][ -]?[0-9]{3}[ -]?[0-9]{4}|0[6-8][0-9][ -]?[0-9]{3}[ -]?[0-9]{4})(?!\d)")
NUMBER_RE = re.compile(r"(?<!\d)(?:\d[ -]?){13,19}(?!\d)")
SKIP_SUFFIXES = (
    ".png", ".jpg", ".jpeg", ".gif", ".ico", ".woff", ".woff2", ".mp4", ".zip",
    ".tar", ".gz", ".exe", ".dll", ".so", ".dylib", ".bin",
)
SKIP_PATHS = (
    ".git/", "node_modules/", "dist/", "build/", "out/", "coverage/",
    "scripts/pii_guard.py",
)
EXTRA_SKIP_PATHS = []
SAFE_EMAILS = (
    "example.com", "example.org", "example.net", "localhost", "users.noreply.github.com",
    "github-actions[bot]@users.noreply.github.com", "41898282+github-actions[bot]@users.noreply.github.com",
    "158243242+devin-ai-integration[bot]@users.noreply.github.com",
)


def skip_path(path):
    lower = path.lower()
    if lower.endswith(SKIP_SUFFIXES) or any(lower.startswith(p) for p in SKIP_PATHS):
        return True
    return any(lower == p or lower.startswith(p.rstrip("/") + "/") for p in EXTRA_SKIP_PATHS)


def luhn_valid(digits):
    total = 0
    double = False
    for char in reversed(digits):
        n = ord(char) - 48
        if double:
            n *= 2
            if n > 9:
                n -= 9
        total += n
        double = not double
    return total % 10 == 0


def valid_sa_id(digits):
    if len(digits) != 13 or not luhn_valid(digits):
        return False
    try:
        year = int(digits[0:2])
        month = int(digits[2:4])
        day = int(digits[4:6])
        return 1 <= month <= 12 and 1 <= day <= 31 and 0 <= year <= 99
    except ValueError:
        return False


def valid_card(digits):
    return 13 <= len(digits) <= 19 and luhn_valid(digits)


def load_private_patterns(path):
    if not path or not os.path.exists(path):
        return []
    try:
        data = json.load(open(path, encoding="utf-8"))
        return [(entry["label"], re.compile(entry["pattern"], re.I), True)
                for entry in data.get("patterns", [])]
    except (OSError, ValueError, KeyError, TypeError) as exc:
        print(f"::error::pii-guard: private pattern file is malformed ({exc})")
        sys.exit(1)


def line_hits(line, private_rules, contextual):
    hits = []
    for label, pattern, _ in private_rules:
        if pattern.search(line):
            hits.append(("private pattern: " + label, True))

    for match in NUMBER_RE.finditer(line):
        digits = re.sub(r"\D", "", match.group(0))
        if valid_sa_id(digits):
            hits.append(("possible South African ID number", False))
        elif valid_card(digits) and re.search(r"card|payment|pan|cvv|expiry", line, re.I):
            hits.append(("possible payment card number", False))
    if contextual:
        for match in EMAIL_RE.finditer(line):
            email = match.group(0).lower()
            domain = email.rsplit("@", 1)[1]
            safe_domains = [safe for safe in SAFE_EMAILS if "@" not in safe]
            if email not in SAFE_EMAILS and not any(
                domain == safe or domain.endswith("." + safe) for safe in safe_domains
            ):
                hits.append(("email address", False))
                break
        if PHONE_RE.search(line) and re.search(r"phone|mobile|tel|whatsapp|contact|cell", line, re.I):
            hits.append(("phone number in contact context", False))
    return hits


def scan_line(findings, seen, path, lineno, line, private_rules, contextual):
    for label, private in line_hits(line, private_rules, contextual):
        key = (path, lineno, label)
        if key not in seen:
            seen.add(key)
            findings.append((path, lineno, label, private))


def scan_lines(findings, seen, path, lines, private_rules, contextual):
    for lineno, line in enumerate(lines, 1):
        scan_line(findings, seen, path, lineno, line, private_rules, contextual)


def tracked_files():
    out = subprocess.run(["git", "ls-files"], capture_output=True, text=True, check=True)
    for path in out.stdout.splitlines():
        if not skip_path(path):
            yield path


def scan_tree(findings, seen, private_rules, contextual):
    count = 0
    for path in tracked_files():
        try:
            with open(path, encoding="utf-8", errors="replace") as fh:
                scan_lines(findings, seen, path, fh.read().splitlines(), private_rules, contextual)
                count += 1
        except (OSError, UnicodeError):
            continue
    return count


def commits_in_range(git_range):
    out = subprocess.run(["git", "rev-list", "--reverse", git_range], capture_output=True, text=True)
    if out.returncode != 0:
        print("::error::pii-guard: cannot list commits in the selected range")
        sys.exit(1)
    return [line for line in out.stdout.splitlines() if line]


def scan_commit_range(findings, seen, git_range, private_rules, contextual):
    commits = commits_in_range(git_range)
    for commit in commits:
        out = subprocess.run(
            ["git", "show", "--format=", "-m", "--unified=0", "--no-color", "--no-ext-diff", "--no-renames", commit],
            capture_output=True, text=True, errors="replace",
        )
        if out.returncode != 0:
            print("::error::pii-guard: cannot read a commit in the selected range")
            sys.exit(1)
        path = None
        new_lineno = None
        for raw in out.stdout.splitlines():
            if raw.startswith("diff --git "):
                path = None
                new_lineno = None
                continue
            if raw.startswith("+++ "):
                target = raw[4:]
                path = target[2:] if target.startswith("b/") else None
                if path is not None and skip_path(path):
                    path = None
                continue
            hunk = HUNK_RE.match(raw)
            if hunk:
                new_lineno = int(hunk.group(1))
                continue
            if path is None or new_lineno is None:
                continue
            if raw.startswith("+"):
                scan_line(findings, seen, path, new_lineno, raw[1:], private_rules, contextual)
                new_lineno += 1
            elif raw.startswith("-") or raw.startswith("\\"):
                continue
            else:
                new_lineno += 1
    return len(commits)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--git-range")
    parser.add_argument("--patterns", default=os.environ.get("PII_GUARD_PATTERNS", ".pii-guard-patterns.json"))
    parser.add_argument("--require-patterns", action="store_true")
    parser.add_argument("--no-contextual", action="store_true", help="disable email/phone contextual detectors")
    parser.add_argument("--exclude-file", help="newline-delimited private-only paths excluded from PII scanning")
    args = parser.parse_args()

    if args.exclude_file and os.path.exists(args.exclude_file):
        with open(args.exclude_file, encoding="utf-8") as fh:
            EXTRA_SKIP_PATHS.extend(
                line.strip() for line in fh
                if line.strip() and not line.lstrip().startswith("#")
            )

    private_rules = load_private_patterns(args.patterns)
    if args.require_patterns and not private_rules:
        print("::error::pii-guard: exact private pattern set is required for publication but missing")
        return 1

    contextual = not args.no_contextual
    findings = []
    seen = set()
    scanned = scan_tree(findings, seen, private_rules, contextual=False)
    commits = 0
    if args.git_range:
        commits = scan_commit_range(findings, seen, args.git_range, private_rules, contextual)

    print(f"pii-guard: scanned {scanned} tracked files and {commits} commit(s); exact patterns: {len(private_rules)}")
    if not findings:
        print("pii-guard: clean")
        return 0

    for path, lineno, label, private in findings:
        source = "private exact pattern" if private else "high-precision detector"
        print(f"::error file={path},line={lineno}::[{label}] {source}; matching text redacted")
    print(f"pii-guard: {len(findings)} finding(s)")
    return 1


if __name__ == "__main__":
    sys.exit(main())
