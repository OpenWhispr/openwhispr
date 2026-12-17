const { LOCAL_CONNECTOR_ACCOUNT_ID } = require("./connectorIpc");

function createSalesforceNoteReader({ database, getAccountId }) {
  return function getSalesforceNote(noteId, ownerAccountId) {
    // The connector login and local note database must still belong to the
    // account that began the action, including across awaits in the connector.
    // Signed out, the device's own connector owner reads the signed-out notes.
    if (
      !ownerAccountId ||
      ownerAccountId !== getAccountId() ||
      ownerAccountId !== (database.activeAccountId ?? LOCAL_CONNECTOR_ACCOUNT_ID)
    )
      return null;
    return database.getNote(noteId);
  };
}

module.exports = { createSalesforceNoteReader };
