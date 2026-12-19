// ---------------------------------------------------------------------
// payment-rejection.js
// dashboard.js calls rejectPaymentWithReason() and rejectionReasonLineHTML(),
// but this file was missing from the project, so the Reject button threw
// a ReferenceError. Added here.
// ---------------------------------------------------------------------
function rejectionReasonLineHTML(p) {
  if (!p || p.status !== "rejected" || !p.rejectionReason) return "";
  return `<div class="card-sub" style="margin-top:4px;">Reason: ${escapeHTML(p.rejectionReason)}</div>`;
}

// Asks staff for a reason, saves the rejection and notifies the tenant.
// Resolves true if the payment was rejected, false if staff cancelled.
async function rejectPaymentWithReason(id, paymentDoc, btn) {
  const amt = paymentDoc ? Number(paymentDoc.data().amount || 0).toLocaleString() : "";
  const reason = prompt(`Why is this payment${amt ? " of KSh " + amt : ""} being rejected? The tenant will see this.`, "");
  if (reason === null) return false;

  if (btn) btn.disabled = true;
  try {
    await db.collection("payments").doc(id).update({
      status: "rejected",
      rejectionReason: reason.trim() || null
    });
    const tenantId = paymentDoc && paymentDoc.data().tenantId;
    if (tenantId) {
      addNotification(
        tenantId,
        "payment_rejected",
        `Your payment${amt ? " of KSh " + amt : ""} was rejected${reason.trim() ? ": " + reason.trim() : "."}`,
        { paymentId: id }
      );
    }
    return true;
  } catch (err) {
    alert("Couldn't update: " + err.message);
    if (btn) btn.disabled = false;
    return false;
  }
}
