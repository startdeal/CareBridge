# Permissions

Every permission is declared once, in `shared/src/permissions.ts`. The API checks, the pages, the role editor and the `Permission` table all follow from that file.

## Adding one for a new feature

1. Declare it in its module (or add a module):

   ```ts
   permissions('Expenses', {
     'expenses.view': { action: 'View', label: 'View expenses', description: 'See expense claims' },
     'expenses.approve': { action: 'Approve', label: 'Approve expenses', description: 'Approve or reject claims', requires: 'expenses.view' },
   }),
   ```

2. Check it in the API: `router.post('/:id/approve', requirePermission('expenses.approve'), …)`. A key that is not declared does not compile.
3. Use it on the page: `p: 'expenses.view'` in `NAV` (`web/src/Layout.tsx`) with `g('expenses.view', …)` on the route, and `can('expenses.approve')` for a button.

When the server starts it adds the permission to the database. Admin has it at once. No other role does: it is marked **New** on the Roles page until an Admin marks it as seen, and Admin chooses who gets it.

| Field | Meaning |
|---|---|
| `action` | View, Create, Edit, Delete, Assign, Approve, Export or Manage |
| `feature` | The part of the module, when it has several |
| `requires` | A permission it is meaningless without. Granting this one grants that one too |
| `roleTypes` | Whether Developer or Sales roles may hold it. Left out: General roles only |
| `adminOnly` | Only the built-in Admin role has it. No role can be given it |

`server/tests/permissions.test.ts` fails when an API route has no permission check (or no reason on its reviewed list), when a declared permission is never checked, and when a declaration is faulty.

## The one that can also be given per person

`messages.bulk` (groups and bulk messages) can be given in two ways, both by Admin only:

- **To a role**, in the role editor, like any other permission. Everyone with the role has it, and a role of any type may hold it.
- **To one person**, on their page under **Team**. This is stored in `User.bulkMessaging` and stays theirs when their role changes.

Either is enough, and neither takes the other away (`personPermissions` in `server/src/services/roles.ts`):

| Role | Person | Allowed |
|---|---|---|
| Yes | Yes | Yes |
| Yes | No | Yes, from the role. To take it away, edit the role or give the person another one |
| No | Yes | Yes, their own |
| No | No | No |

There is no way to refuse it to one person whose role gives it. In the code it is checked like any other permission: creating groups, managing them and bulk messages all need this one key. Direct messages need none.

## Changing or removing one

- **Name or description:** edit it; the database follows at the next start.
- **Key:** do not rename it, and do not use an old one for something else. Roles hold it by its key. If you must, add a Prisma migration that moves the rows in `RolePermission`.
- **Removing:** delete the declaration. It is marked retired, never deleted. Roles keep it stored, without effect, and the role editor says so. If it returns, those roles hold it again and Admin sees it marked New.

## What synchronization does not do

It never gives a role a permission, never takes one away, and never deletes a row. Additions, returns and retirements are in the audit log.

## Your own access

Permissions are read from the database on every request, so a change applies to the next one. People who are signed in are told at once and their menu and pages follow (within a minute where live updates cannot get through). Attendance and leave of one's own come with the Sales or Developer role type, not with a permission.
