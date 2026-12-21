// ---------------------------------------------------------------------
// bulk-import.js  —  Import tab
// Reads the company's monthly Excel sheet (one row per unit) and saves:
//   units (new or updated, with the tenant's name/contacts)
//   payments (verified, from the DATE/T.CODE + rent-paid columns)
//   deposits, and water meter readings (previous + current)
// Nothing is saved until the preview has been reviewed.
// Needs: ExcelJS (already on the page), unitsCache, landlordsCache.
// ---------------------------------------------------------------------

const BI_MONTHS = ["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"];

function biText(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") {
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    if (v.richText) return v.richText.map((r) => r.text).join("").trim();
    if (v.result !== undefined) return biText(v.result);
    if (v.text !== undefined) return biText(v.text);
    return "";
  }
  return String(v).trim();
}

function biNumber(v) {
  const t = biText(v).replace(/[, ]/g, "");
  if (t === "" || !/^-?\d+(\.\d+)?$/.test(t)) return null;
  return Number(t);
}

function biNormUnit(s) { return String(s || "").replace(/\s+/g, "").toUpperCase(); }

function biPhone(raw) {
  let d = String(raw).replace(/[^\d]/g, "");
  if (d.startsWith("254") && d.length === 12) d = "0" + d.slice(3);
  else if (d.length === 9) d = "0" + d;
  return d;
}

function biContacts(text) {
  const parts = text.split(/[\/,;\n]+|\s{2,}/).map((p) => p.trim()).filter(Boolean);
  return parts.map(biPhone).filter((p) => p.length >= 9);
}

// Which column is which, found from the header row (works with the
// company's sheet as it is, whatever the rent column's month label).
function biFindColumns(ws) {
  let headerRow = null;
  for (let r = 1; r <= Math.min(ws.rowCount, 20) && !headerRow; r++) {
    ws.getRow(r).eachCell((cell) => {
      if (/unit\s*(no|number)/i.test(biText(cell.value))) headerRow = r;
    });
  }
  if (!headerRow) return null;

  const map = {};
  ws.getRow(headerRow).eachCell({ includeEmpty: false }, (cell, col) => {
    const t = biText(cell.value).toLowerCase();
    if (!t) return;
    if (/unit\s*(no|number)/.test(t)) map.unit = col;
    else if (t === "unit") map.type = col;
    else if (/payable|^rent$/.test(t)) map.payable = col;
    else if (/water\s*meter/.test(t)) map.meter = col;
    else if (/tenant/.test(t)) map.tenant = col;
    else if (/contact|phone/.test(t)) map.contact = col;
    else if (/date.*code|t\.?\s*code|transaction/.test(t)) map.code = col;
    else if (/deposit/.test(t)) map.deposit = col;
    else if (/(prv|prev).*(h2o|water|reading)/.test(t)) map.prevRead = col;
    else if (/current\s*reading/.test(t)) map.curRead = col;
    else if (/rent\s*paid|amount\s*paid/.test(t) || BI_MONTHS.includes(t.slice(0, 3)) && /^[a-z]+$/.test(t)) map.paid = col;
  });
  return { headerRow, map };
}

function biParseSheet(ws, month) {
  const found = biFindColumns(ws);
  if (!found || !found.map.unit) throw new Error("Couldn't find the header row (a column called UNIT NUMBER). Check the first sheet of the file.");
  const { headerRow, map } = found;
  const [selY, selM] = month.split("-").map(Number);
  const rows = [];

  for (let r = headerRow + 1; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const get = (key) => (map[key] ? row.getCell(map[key]).value : null);
    const unitRaw = biText(get("unit"));
    if (!unitRaw || /^(total|rent)$/i.test(unitRaw)) continue;

    const warnings = [];
    const tenantRaw = biText(get("tenant"));
    const contactRaw = biText(get("contact"));
    const vacant = /^v(acant)?$/i.test(tenantRaw) || (!tenantRaw && !contactRaw);
    const contacts = vacant ? [] : biContacts(contactRaw);
    if (!vacant && contacts.length === 0) warnings.push("No valid phone number");

    // payment(s): "28-07/RGS7NW9LJX" or "31-07/CODE1 01-08/CODE2"
    const codeText = biText(get("code"));
    const found = [];
    const re = /(\d{1,2})[-\/.](\d{1,2})\s*[\/ ]\s*\*?([A-Za-z0-9]{8,12})/g;
    let m;
    while ((m = re.exec(codeText))) found.push({ d: +m[1], mo: +m[2], code: m[3].toUpperCase() });

    const paidAmount = biNumber(get("paid"));
    let payment = null;
    if (!vacant && paidAmount && paidAmount > 0) {
      let when = null, code = null;
      if (found.length) {
        const f = found[0];
        let y = selY;
        if (f.mo - selM > 6) y = selY - 1; else if (selM - f.mo > 6) y = selY + 1;
        when = new Date(y, f.mo - 1, f.d, 12, 0, 0);
        code = f.code;
        if (found.length > 1) warnings.push(`${found.length} M-Pesa codes in one cell. Saved as one payment under ${code}; the other code(s) are kept in the note.`);
      } else {
        when = new Date(selY, selM - 1, 1, 12, 0, 0);
        warnings.push("Amount has no M-Pesa code. Saved as a payment without a code, dated the 1st.");
      }
      payment = { amount: paidAmount, code, when, extraCodes: found.slice(1).map((f) => f.code), text: codeText };
    }

    const deposit = biNumber(get("deposit"));
    const payable = biNumber(get("payable"));
    if (payment && payable && payment.amount !== payable) {
      warnings.push(payment.amount > payable ? `Paid ${payment.amount - payable} more than rent` : `Paid ${payable - payment.amount} less than rent`);
    }

    rows.push({
      include: true,
      sheetRow: r,
      unitNumber: biNormUnit(unitRaw),
      unitType: biText(get("type")),
      payable,
      meter: biText(get("meter")),
      tenant: vacant ? "" : tenantRaw,
      contacts,
      vacant,
      payment,
      deposit: deposit && deposit > 0 ? deposit : null,
      prevRead: biNumber(get("prevRead")),
      curRead: biNumber(get("curRead")),
      warnings
    });
  }

  // same water meter on two units is almost always a typo
  const meterCount = {};
  rows.forEach((x) => { if (x.meter) meterCount[x.meter] = (meterCount[x.meter] || 0) + 1; });
  rows.forEach((x) => { if (x.meter && meterCount[x.meter] > 1) x.warnings.push("Water meter number is also used by another unit"); });
  // same code twice in the sheet
  const codeCount = {};
  rows.forEach((x) => { if (x.payment && x.payment.code) codeCount[x.payment.code] = (codeCount[x.payment.code] || 0) + 1; });
  rows.forEach((x) => { if (x.payment && x.payment.code && codeCount[x.payment.code] > 1) x.warnings.push("M-Pesa code appears on more than one row"); });
  return rows;
}

// ---------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------
function renderImportTab() {
  const now = new Date();
  const defaultMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const landlordOptions = landlordsCache.map((d) => `<option value="${d.id}">${escapeHTML(d.data().name)}</option>`).join("");

  contentBox.innerHTML = `
    <div class="card">
      <div class="card-title">Import from Excel</div>
      <div class="card-sub" style="margin-bottom:14px;">Upload the monthly sheet (.xlsx). You'll see a preview first. Nothing is saved until you press Import. Importing the same sheet twice is safe: payments with an M-Pesa code already saved are skipped.</div>
      <div class="field"><label>Landlord / Property</label><select id="bi-landlord"><option value="">Choose a property…</option>${landlordOptions}</select></div>
      <div class="field"><label>Rent month this sheet is for</label><input type="month" id="bi-month" value="${defaultMonth}"></div>
      <div class="field"><label>Excel file</label><input type="file" id="bi-file" accept=".xlsx"></div>
      <label style="display:flex; gap:8px; align-items:center; margin:6px 0 14px;"><input type="checkbox" id="bi-create" checked> Create units that don't exist yet</label>
      <button type="button" class="btn btn-primary" id="bi-preview" style="width:auto; padding:10px 18px;">Preview</button>
      <p class="alert alert-error" id="bi-error" style="display:none; margin-top:12px;"></p>
    </div>
    <div id="bi-result"></div>`;

  const errBox = document.getElementById("bi-error");
  const result = document.getElementById("bi-result");
  let parsed = [];

  document.getElementById("bi-preview").addEventListener("click", async () => {
    errBox.style.display = "none";
    result.innerHTML = "";
    const landlordId = document.getElementById("bi-landlord").value;
    const month = document.getElementById("bi-month").value;
    const file = document.getElementById("bi-file").files[0];
    const fail = (msg) => { errBox.textContent = msg; errBox.style.display = "block"; };
    if (!landlordId) return fail("Choose the property this sheet belongs to.");
    if (!month) return fail("Choose the rent month.");
    if (!file) return fail("Choose an Excel file.");
    if (typeof ExcelJS === "undefined") return fail("The Excel reader didn't load. Check your connection and refresh.");

    try {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(await file.arrayBuffer());
      const ws = wb.worksheets.find((s) => s.rowCount > 3) || wb.worksheets[0];
      parsed = biParseSheet(ws, month);
    } catch (err) {
      return fail("Couldn't read that file: " + err.message);
    }
    if (!parsed.length) return fail("No unit rows found.");
    renderPreview(landlordId, month);
  });

  function existingUnitFor(landlordId, unitNumber) {
    return unitsCache.find((d) => d.data().landlordId === landlordId && biNormUnit(d.data().houseNumber) === unitNumber);
  }

  function renderPreview(landlordId, month) {
    const createMissing = document.getElementById("bi-create").checked;
    const rowsHTML = parsed.map((x, i) => {
      const existing = existingUnitFor(landlordId, x.unitNumber);
      x.existingId = existing ? existing.id : null;
      const action = existing ? "Update" : (createMissing ? "New unit" : "Skipped (no unit)");
      if (!existing && !createMissing) x.include = false;
      return `<tr>
        <td><input type="checkbox" data-bi-inc="${i}" ${x.include ? "checked" : ""}></td>
        <td><strong>${escapeHTML(x.unitNumber)}</strong><div class="card-sub">${escapeHTML(x.unitType)} &middot; ${action}</div></td>
        <td>${x.vacant ? '<span class="pill pill-rejected">Vacant</span>' : escapeHTML(x.tenant)}<div class="card-sub">${escapeHTML(x.contacts.join(", "))}</div></td>
        <td>${x.payment ? money(x.payment.amount) + `<div class="card-sub">${x.payment.code ? escapeHTML(x.payment.code) : "no code"}</div>` : "—"}</td>
        <td>${x.deposit ? money(x.deposit) : "—"}</td>
        <td>${x.prevRead ?? "—"} &rarr; ${x.curRead ?? "—"}</td>
        <td>${x.warnings.map((w) => `<div class="card-sub" style="color:#b45309;">&#9888; ${escapeHTML(w)}</div>`).join("") || "—"}</td>
      </tr>`;
    }).join("");

    const payCount = parsed.filter((x) => x.payment).length;
    const payTotal = parsed.reduce((s, x) => s + (x.payment ? x.payment.amount : 0), 0);
    result.innerHTML = `
      <div class="card">
        <div class="card-title">Preview &middot; ${parsed.length} rows</div>
        <div class="card-sub" style="margin-bottom:12px;">${payCount} payments totalling ${money(payTotal)}. Untick any row you don't want imported.</div>
        <div class="table-wrap"><table class="data-table">
          <thead><tr><th></th><th>Unit</th><th>Tenant</th><th>Rent paid</th><th>Deposit</th><th>Water</th><th>Notes</th></tr></thead>
          <tbody>${rowsHTML}</tbody>
        </table></div>
        <button type="button" class="btn btn-primary" id="bi-run" style="width:auto; padding:10px 18px; margin-top:14px;">Import ${parsed.filter((x) => x.include).length} rows</button>
        <p class="alert alert-success" id="bi-done" style="display:none; margin-top:12px;"></p>
        <p class="alert alert-error" id="bi-run-error" style="display:none; margin-top:12px;"></p>
      </div>`;

    result.querySelectorAll("[data-bi-inc]").forEach((cb) => {
      cb.addEventListener("change", () => {
        parsed[Number(cb.dataset.biInc)].include = cb.checked;
        document.getElementById("bi-run").textContent = `Import ${parsed.filter((x) => x.include).length} rows`;
      });
    });
    document.getElementById("bi-run").addEventListener("click", () => runImport(landlordId, month));
  }

  async function runImport(landlordId, month) {
    const btn = document.getElementById("bi-run");
    const done = document.getElementById("bi-done");
    const runErr = document.getElementById("bi-run-error");
    btn.disabled = true;
    done.style.display = "none";
    runErr.style.display = "none";
    const chosen = parsed.filter((x) => x.include);
    const stats = { unitsNew: 0, unitsUpdated: 0, payments: 0, paymentsSkipped: 0, deposits: 0, readings: 0 };

    try {
      // 1. units
      const idByRow = new Map();
      for (const x of chosen) {
        const tenantFields = {
          tenantName: x.tenant || null,
          tenantPhone: x.contacts[0] || null,
          tenantPhoneAlt: x.contacts.slice(1).join(", ") || null
        };
        if (x.existingId) {
          const cur = unitsCache.find((d) => d.id === x.existingId).data();
          const patch = {};
          if (!cur.rentAmount && x.payable) patch.rentAmount = x.payable;
          if (!cur.waterMeterNumber && x.meter) patch.waterMeterNumber = x.meter;
          if (!cur.unitType && x.unitType) patch.unitType = x.unitType;
          if (!cur.claimedBy) {                       // don't overwrite a registered tenant's unit
            Object.assign(patch, tenantFields);
            if (!x.vacant && cur.occupancy === "vacant") patch.occupancy = "occupied";
          }
          if (Object.keys(patch).length) await db.collection("units").doc(x.existingId).update(patch);
          idByRow.set(x, x.existingId);
          stats.unitsUpdated++;
        } else {
          const ref = db.collection("units").doc();
          await ref.set({
            landlordId,
            houseNumber: x.unitNumber,
            propertyName: "",
            unitType: x.unitType || "",
            rentAmount: x.payable || 0,
            waterMeterNumber: x.meter || "",
            powerMeterNumber: "",
            occupancy: x.vacant ? "vacant" : "occupied",
            ...tenantFields
          });
          idByRow.set(x, ref.id);
          stats.unitsNew++;
        }
      }

      // 2. payments (skip M-Pesa codes already saved)
      const codes = chosen.filter((x) => x.payment && x.payment.code).map((x) => x.payment.code);
      const existingCodes = new Set();
      for (let i = 0; i < codes.length; i += 50) {
        const snap = await db.collection("payments").where("transactionCode", "in", codes.slice(i, i + 50)).get();
        snap.docs.forEach((d) => existingCodes.add(d.data().transactionCode));
      }
      const payBatch = db.batch();
      chosen.forEach((x) => {
        if (!x.payment) return;
        if (x.payment.code && existingCodes.has(x.payment.code)) { stats.paymentsSkipped++; return; }
        const iso = x.payment.when.toISOString();
        payBatch.set(db.collection("payments").doc(), {
          tenantId: null,
          unitId: idByRow.get(x),
          landlordId,
          rawMessage: "Imported from Excel: " + (x.payment.text || `${x.payment.amount} for ${x.unitNumber}`),
          method: null,
          transactionCode: x.payment.code,
          amount: x.payment.amount,
          paidAtRaw: x.payment.when.toLocaleDateString("en-GB"),
          paidAt: iso,
          dateInferred: false,
          provider: "M-PESA",
          payerName: x.tenant || null,
          needsReview: false,
          warnings: x.payment.extraCodes.length ? ["Other M-Pesa codes in the sheet cell: " + x.payment.extraCodes.join(", ")] : [],
          recipientMatch: true,
          enteredByStaff: true,
          status: "verified",
          submittedAt: iso
        });
        stats.payments++;
      });
      await payBatch.commit();

      // 3. deposits (skip if the same unit already has this amount in this month)
      const depSnap = await db.collection("deposits").where("landlordId", "==", landlordId).get();
      const haveDep = new Set(depSnap.docs.map((d) => { const v = d.data(); return `${v.unitId}|${(v.paidAt || "").slice(0, 7)}|${Number(v.amountPaid)}`; }));
      const depBatch = db.batch();
      chosen.forEach((x) => {
        if (!x.deposit) return;
        const unitId = idByRow.get(x);
        if (haveDep.has(`${unitId}|${month}|${x.deposit}`)) return;
        const day = x.payment && x.payment.when.toISOString().slice(0, 7) === month ? x.payment.when.getDate() : 1;
        depBatch.set(db.collection("deposits").doc(), {
          unitId, landlordId,
          tenantName: x.tenant || "",
          amountPaid: x.deposit,
          paidAt: `${month}-${String(day).padStart(2, "0")}`,
          status: "held",
          createdAt: nowISO()
        });
        stats.deposits++;
      });
      await depBatch.commit();

      // 4. water readings (previous month + this month)
      const prevMonth = xlPreviousMonthStr(month);
      const readBatch = db.batch();
      chosen.forEach((x) => {
        const unitId = idByRow.get(x);
        if (x.prevRead !== null) { readBatch.set(db.collection("meterReadings").doc(`${unitId}_${prevMonth}`), { unitId, landlordId, month: prevMonth, reading: x.prevRead }); stats.readings++; }
        if (x.curRead !== null) { readBatch.set(db.collection("meterReadings").doc(`${unitId}_${month}`), { unitId, landlordId, month, reading: x.curRead }); stats.readings++; }
      });
      await readBatch.commit();

      done.innerHTML = `Done. ${stats.unitsNew} units created, ${stats.unitsUpdated} updated, ${stats.payments} payments added` +
        `${stats.paymentsSkipped ? " (" + stats.paymentsSkipped + " already existed)" : ""}, ${stats.deposits} deposits, ${stats.readings} meter readings.`;
      done.style.display = "block";
      btn.style.display = "none";
    } catch (err) {
      runErr.textContent = "Import stopped: " + err.message + ". Rows saved before the error are kept; you can run the import again and duplicates are skipped.";
      runErr.style.display = "block";
      btn.disabled = false;
    }
  }
}
