# Share project knowledge with Git

Use your team’s existing repository and directory layout. A project can serve several spaces from one repository. Linking a path to a space helps sessions find it. It doesn’t change repository permissions.

## Connect and sync

1. Install Git and verify access using your own credentials. Use an existing SSH setup or credential manager. Keep passwords and tokens out of URLs.
2. In the project overview, choose a space and **连接项目 Git**. Enter a trusted repository URL or an absolute local repository path. Leave the publication branch blank to use the remote default or enter the branch your team reads.
3. Sync, select relevant files and save the association. In team mode, check which paths will be shared. Each device connects its own authorized source.
4. The gateway syncs configured sources on project initialization, checks every five minutes while running, and checks again before a reviewed push. Use **同步** to refresh now. The gateway reads committed snapshots independently of uncommitted changes in your working tree.

## Find the source behind an answer

In **项目知识**, use Ctrl+F to search paths and content. Use F3 or Shift+F3 for the next or previous hit. Switch to exact phrase mode when spaces matter. The agent can use `search_files` with `mode: "all"` and pass the result’s `snapshotId` to `read_file` as `expectedSnapshot`. Search itself doesn’t fetch remote changes.

In the space’s reference panel, check which revision the gateway returned to a particular session. A reference may go stale. Refresh the source and compare changes before acting on old advice.

## Review a proposed change

An agent can prepare a proposal with `propose_change`. Review the diff, baseline, target and audience. If the baseline changed, reapply the intended edit to the new version and review again.

- With repository write access, push the reviewed proposal to its own branch.
- With read-only upstream access, create and sync a personal fork first. Choose **推送到个人 Fork** when reviewing. The fork needs a branch pointing at the reviewed baseline. Check the fork’s visibility.

Open a PR or MR on the Git host from `team/proposal/<id>` to the publication branch. After merge, sync the upstream source. A proposal or a successful push alone doesn’t update the shared published snapshot.
