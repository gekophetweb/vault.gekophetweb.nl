import type { TeamChangeSigner } from "@vault/api-client";
import type { AccountApi } from "./account.js";

/** The api with every change to a team for everybody signed (`VaultAccount.signTeamChange`). An older server ignores it. */
export const withTeamSignatures = (api: AccountApi, sign: TeamChangeSigner): AccountApi => ({
  ...api,
  moveItemToTeam: (id, b) => api.moveItemToTeam(id, b, sign),
  renameTeam: (id, b) => api.renameTeam(id, b, sign),
  putTeamNotes: (id, b) => api.putTeamNotes(id, b, sign),
  rotateTeam: (id, b) => api.rotateTeam(id, b, sign),
  confirmMember: (id, userId, b) => api.confirmMember(id, userId, b, sign),
  reconfirmMember: (id, userId, b) => api.reconfirmMember(id, userId, b, sign),
  emptyTeamTrash: (id, b) => api.emptyTeamTrash(id, b, sign),
  removeMember: (id, userId) => api.removeMember(id, userId, sign),
  suspendMember: (id, userId) => api.suspendMember(id, userId, sign),
  unsuspendMember: (id, userId) => api.unsuspendMember(id, userId, sign),
  setMemberRole: (id, userId, b) => api.setMemberRole(id, userId, b, sign),
});
