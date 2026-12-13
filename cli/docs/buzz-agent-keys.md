# Buzz agent keys

On Windows, dot-source the reusable provisioning script so the current PowerShell process receives the usable secret without printing it:

```powershell
. .\tools\Get-BuzzAgentKey.ps1 -Agent <slug>
# The result object shows public identity and provisioning status only.
# $env:BUZZ_SECRET_KEY is available to commands launched by this PowerShell process.
```

Use `-SkipAllowlist` to leave relay membership unchanged. Supply the path to the existing `buzz-admin` executable with `-BuzzAdminPath` (or set `BUZZ_ADMIN_EXE`) to make relay membership idempotently. If unavailable, the output gives the exact reversible add-member command. `-ConfigPath` may be repeated to inspect the agent's own config or environment files; file contents and key values are read in process and never printed.

The script checks slug-matched Credential Manager target names first, including alternate target spellings, and reads the standard `A2A/BUZZ_<SLUG>_SECRET_KEY` target. It checks caller `BUZZ_SECRET_KEY` when `BUZZ_AGENT_SLUG` matches the requested slug, and agent-specific config/env files discovered under the agent's profile or passed with `-ConfigPath`. One existing identity is reused; if its key is outside the standard target, it is copied into that target while the source remains. Multiple different keys stop with target names and derived public keys for review. Only when no key exists does it generate a secp256k1 Nostr key and write it to the standard Credential Manager target. Credential Manager user field is `buzz-board-<slug>`.

The script is idempotent: repeated calls reuse the same identity and do not rewrite the credential. The only persistent secret store is Windows Credential Manager; secrets are passed to the local helper through process pipes, never command-line arguments, stdout, stderr, logs, or files. Relay membership is reversible with `buzz-admin remove-member --pubkey <hex>`.

The host-side helper is `E:\Tools\autostart\WinCred.ps1`. On RICH-SERVER, the prior host procedure identified MinIO at `http://127.0.0.1:9090`; credential source is the AgenticStack compose project's `.env`, variables `MINIO_ROOT_USER` and `MINIO_ROOT_PASSWORD`. Retrieve them through the approved local MinIO client configuration, keeping values out of command output. Upload this procedure to bucket `sot-documents`, object `procedures/buzz-agent-keys.md`.
