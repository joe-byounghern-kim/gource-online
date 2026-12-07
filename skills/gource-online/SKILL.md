---
name: gource-online
description: Show a git repository's history as a Gource animation with Gource Online. Use when the user asks to show, visualize, play or watch a repository's history (or "this project") in Gource Online, or in Gource in the browser. A repository on this computer is read here with the gource-online command and nothing is uploaded; a public GitHub or GitLab repository the user names opens on gource.online with a link. Not for running an installed desktop gource program or rendering a video file.
---

# Gource Online

Gource Online plays a repository's history as Gource's animated tree: files branch out, and each
contributor flies to the files they change, commit by commit. Pick the route first.

## Choose the route

- **A repository on this computer** (the current project, any local checkout): use the local
  route, also when it has a GitHub or GitLab remote. Do not turn its remote into a gource.online
  link: the repository may be private, and its name would be sent to the hosted service. A
  private or local-only repository has no shareable link: if the user asks for one, say so.
- **A GitHub or GitLab repository known to be public** (the user says so, or names a public
  project): use the hosted route, also when they want a link to share, or a branch, a date range
  or a folder, which the link's options give.

## Local route

It needs git and Node.js 18.18 or later. It reads the whole history of the branch that is checked
out, from the top of the repository. It has no branch, date or folder options: if the user asks
for one, say so. Never switch branches, stash or change the repository to change what it shows.

1. `cd` to the top of the repository (the command takes no folder argument), then run it in the
   background, because it keeps serving until it is stopped:

   ```
   npx -y gource-online@0.2.0-beta.5 --no-open
   ```

2. Read its output. It names the repository it reads: `Reading the history of <path>` when its
   output is piped, `✓ Read the history of <path>` in a terminal. Tell the user that path. Then
   wait for the link: a line that holds nothing but an address starting with `http://127.0.0.1:`,
   indented by two spaces and never styled. Give the user the whole address, including everything
   after `#`: without it the page has nothing to play.
3. It keeps running after your reply, so the user can open the link; a page already open keeps
   playing after it stops. Stop it when the user asks or says they are done, or before you move on
   to unrelated work.

Leave out `--no-open` only when the user wants the browser opened for them. Use `--port <n>` only
when they ask for a port.

**Stopping it.** Stop the background task, or send SIGINT or SIGTERM to the process you started.
Never send SIGKILL to npx alone: the server underneath keeps running. On Windows, end the whole
tree: `taskkill /T /F /PID <pid>`. Then check that the address no longer answers. If it still
answers, only a wrapper shell stopped (for example the shell of `cd <repo> && npx ...`): send
SIGTERM to the process listening on that port (`lsof -nP -iTCP:<port> -sTCP:LISTEN -t`; on Windows
`netstat -ano | findstr :<port>`, then `taskkill /T /F /PID <pid>`), and check again.

**If you cannot run a background process and stop it later**, do not detach it (`&`, `nohup`,
`start`), and do not run it in the foreground until something kills it: either way the server
keeps running unnoticed. Give the user the command to run in their own terminal instead:

```
npx -y gource-online@0.2.0-beta.5
```

It opens their browser, and Ctrl+C stops it. Or save the history to a file (below): it is then
already on their computer, so give them its path.

Before reading, the command says what it reads: names, emails, dates, commit subjects and file
paths, never file contents. It serves them from 127.0.0.1 only and uploads nothing. Say so if the
user asks about privacy.

### When the user's browser is on another computer

127.0.0.1 is this machine. If you run over SSH, in a container or in a cloud sandbox, the user
cannot open that link. Save the history to a file in a new private temporary folder: outside the
repository, so it is never committed, and where other accounts on a shared machine cannot read it
(`mktemp -d` makes a folder only you can open):

```
npx -y gource-online@0.2.0-beta.5 --output "$(mktemp -d)/history.gitlog"
```

On Windows use `%TEMP%\history.gitlog` (that folder is yours alone). The command prints where it saved the file
(`Saved the history to <path>`); tell the user that full path, and never commit the file.

The file is on this machine. Tell the user to copy it to their computer first (for example
`scp <host>:<path> .` with that path, or the sandbox's own download). Then they open
https://viewer.gource.online and drop the file on the page or choose it; the player reads it in
their browser and uploads nothing. If they cannot copy it, stop there: do not send it anywhere.

Over SSH, the serving command (not `--output`) also prints how to forward the port, if the user
prefers that.

## Hosted route

Give the user a link. Nothing to install or run:

```
https://gource.online/?repo=github.com/<owner>/<repo>
https://gource.online/?repo=gitlab.com/<group>/<project>
```

GitLab subgroups work too (`gitlab.com/<group>/<subgroup>/<project>`). Add any of these when the
user asks for them, joined with `&`, URL-encoded (a branch name may hold `+`, `#` or `&`):

- `branch=<name>`: a branch other than the default one
- `since=YYYY-MM-DD` and `until=YYYY-MM-DD`: a date range
- `path=<subdirectory>`: one folder of the repository

The site reads the history itself. If it says the history is too large, offer a date range or a
subdirectory. This link cannot open a private repository.

## When it fails

The command's errors say what happened, then what to do. The usual ones:

- `... is not inside a git repository`: `cd` into the project's folder.
- `This repository has no commits yet`: there is nothing to show until the first commit.
- `port <n> is already in use`: leave out `--port`.
- `git was not found on this computer`: git is missing.

If git or Node.js is missing, or npx cannot download the package (offline, a blocked registry, a
version not published yet), say so. Do not install anything, change the version or build it from
source unless the user asks.

## Do not

- Never upload a local repository's history anywhere to make a shareable link, and never paste it
  into a web service, a gist or a file-transfer site. A local history stays on this computer.
- Do not drop the version from the command: without it, npx runs whatever npm calls `latest`.
