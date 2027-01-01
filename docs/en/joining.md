# Invite a teammate or join a project

## I have an invitation

Confirm the service address and project with the sender. In Kude choose **加入项目** (Join project), paste the complete invitation and enter your display name. If the address differs from what you expected, stop and check with the sender.

Select a shared space and [connect your own sessions](current.md). Joining the project doesn’t expose your entire conversation list. If a space or recipient is missing, check participation with the organizer.

## Creation keys and invitations

Local sessions on one computer need neither. To share a local project for the first time, ask the relay operator for its address and, if configured, the creation key (`RELAY_ADMIN_KEY`). Keep the key with people authorized to create projects.

The person who first shares a project becomes its administrator. Kude requests the first invitation automatically. Only the project administrator can issue further codes. Each code expires after 24 hours or one successful join. Generating a new code leaves other unused codes valid. Copy the invitation to share just the service address and code.

## I want to invite someone

1. Use your organization’s [relay](relay.md) or prepare a [short LAN trial](lan.md). A local project alone can’t reach another device.
2. Choose **邀请同事** during creation, or **项目总览 → 邀请成员** (Overview → Invite member) as the project administrator. Check the relay address and review what will become visible before connecting.
3. Send the full invitation privately to one teammate. Generate a separate code for every new member. Keep the relay creation key private.
4. Confirm which sessions participate in each space. Add the relevant file paths if you use project Git. Each device needs its own repository access.

## Revoke an invitation

In **项目设置 → 邀请记录** (Project settings → Invitation history), match the last four characters. Revoke an unused code or replace it in one step. The full code cannot be retrieved. If someone already joined, check the member ID in the history and remove the corresponding device under **项目成员** (Project members).

## Use two computers

Kude requires no account. Each project assigns its own member identity. **Invite a new teammate. Pair your own computer.** Update both clients and the relay before pairing.

1. Open the project on the first computer. Select your profile, then **我的设备 → 添加设备 → 生成配对码** (My devices → Add device → Generate code).
2. Transfer the entire pairing message privately. On the new computer choose **关联已有设备** on the welcome screen or in your profile at the bottom left of a local project. Paste the message, verify the service address, optionally name the device and confirm.
3. Both computers can stay online. Your project role, including administrator privileges, and restricted spaces follow you. Connect sessions and Git separately. History, files, sessions and Git credentials stay on the original computer.

Pair each project separately. Codes are single-use and expire in five minutes. Reissuing or cancelling invalidates the old code. Anyone holding it can act as you. Never send it as an invitation. Older display-only links do not merge permissions. Copying a profile makes the two computers compete for one credential.

## Recover your project identity

- **One computer is available.** Remove the lost device under **我的设备**. This disconnects it, invalidates outstanding pairing and backup keys and leaves existing local copies intact. Make a fresh backup.
- **Before losing access.** Generate recovery information under **我的设备 → 身份恢复**. Store the complete message somewhere safe off the device. It is shown once and expires in 365 days. Revoke or replace it at any time.
- **Optional recovery contact.** Under **我的设备**, explicitly designate a trusted project administrator. This person can take over your identity. Ask them to verify your request outside Kude and choose **项目设置 → 项目成员 → 协助恢复**. Their code lasts five minutes. Withdrawing consent or a role change for either person ends the delegation.
- **No devices remain.** Paste recovery information into **关联已有设备** on a new computer. Recovery disconnects all prior devices for that project and clears pairing codes, recovery keys and related delegations. Back up again. It restores membership and permissions only.

With no device, recovery key or designated contact, another administrator can remove the old member and invite you as a new member. Reassign permissions explicitly. A sole administrator cannot recover using a name, ID or creation key.

## Hand over project administration

Use **项目设置 → 项目成员 → 设为管理员** to add a second administrator. Verify the member ID when names match. Keep at least two administrators if possible. Kude prevents demoting the last one.

To step down, demote yourself if another administrator remains, or choose **移交管理权** and have a member accept on the selected device. The request can be withdrawn or declined. It expires in ten minutes or on relay restart. Promotion invalidates the recipient’s prior recovery key. Demotion, transfer, administrator recovery and removal of an administrator’s own device invalidate pending invitations. Administrators do not automatically join restricted spaces. Removing a member disconnects every device they use in this project. Manage Git access separately.

## If joining was interrupted

Check the existing project and connection status first. Resume a pending attempt on the original device. If the code was consumed and there is no recoverable local identity, ask the administrator for help before creating a second membership.
