# 0006. SeaweedFS as the local S3-compatible object store

Status: accepted

## Context

Diffs and transcripts live in object storage (S3 in production). Local development and CI need an
S3-compatible server. The design originally named MinIO, but MinIO stopped publishing community Docker
images and binaries in 2025, so a pinned, maintained image is no longer available.

## Decision

Use SeaweedFS (`chrislusf/seaweedfs`) with its S3 gateway enabled for local development. Every service uses
the AWS SDK v3 S3 client with a configurable endpoint and path-style addressing. Nothing in the code is
specific to SeaweedFS.

## Alternatives considered

- **MinIO from an old tag.** It would stop receiving security fixes.
- **RustFS.** S3-compatible and actively developed, but young (1.0 in 2026).
- **LocalStack.** Emulates far more than we need and is heavier.

## Consequences

Switching to real S3, or to any other S3-compatible store, is a configuration change (`S3_ENDPOINT`,
credentials, bucket).
