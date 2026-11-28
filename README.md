# Cloud Agents

A platform that runs AI coding agents in isolated sandboxes. You give it a repository, a base branch and a
prompt. It boots a hardened container, runs a tool-using agent loop against a fresh clone, streams every step
live to a web control plane, and finishes with a draft pull request.

> Status: under active development. See [docs/roadmap.md](docs/roadmap.md) for what is implemented, what is
> planned, and what is a future idea.
