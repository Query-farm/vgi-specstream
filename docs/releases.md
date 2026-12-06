# Release integrity

[Back to README](../README.md)

Each platform archive has a SHA-256 checksum and a Sigstore signature bundle. The v0.1.0
release was built while the repository was private and also includes a
`.provenance.sigstore.json` bundle containing signed SLSA v1 build metadata: the source commit, Bun version, build target, lockfile digest and workflow
run. The release workflow verifies both signatures before uploading. These portable
bundles do not require GitHub's private-repository attestation service and do not claim
an independently assessed SLSA level. Future public releases use the shared Query.Farm workflow
and GitHub build-provenance attestations.

For v0.1.0, verify the downloaded archive and provenance with Cosign:

```sh
archive=vgi-specstream-v0.1.0-osx_arm64.tar.gz
cosign verify-blob --bundle "$archive.cosign.bundle" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github\.com/Query-farm/vgi-specstream/\.github/workflows/(release|release-private)\.yml@refs/tags/v0\.1\.0$' \
  "$archive"
cosign verify-blob-attestation --type slsaprovenance1 \
  --bundle "$archive.provenance.sigstore.json" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github\.com/Query-farm/vgi-specstream/\.github/workflows/(release|release-private)\.yml@refs/tags/v0\.1\.0$' \
  "$archive"
```
