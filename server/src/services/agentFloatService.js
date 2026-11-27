const db = require('../db/connection');
const { newId } = require('../db/ids');
const { roundUgx } = require('../utils/money');
const { getStoreToday } = require('../utils/storeTime');

const TX_TYPES = ['withdrawal', 'deposit', 'airtime', 'bill_payment', 'send_money'];
const NETWORKS = ['mtn', 'airtel'];

/**
 * Movements for a newly recorded transaction.
 * Already-saved rows keep the cash_delta / float_delta written at the time.
 * Do not recompute or rewrite those historical amounts.
 *
 * Withdrawal: customer takes cash, e-money lands on MoMo float.
 * Deposit and send money: customer gives cash, e-money leaves MoMo float.
 * Airtime: cash in, airtime float out (MoMo float unchanged).
 * Bill payment: cash in, MoMo float out.
 */
function deltasForType(transactionType, amount) {
  const a = roundUgx(amount);
  if (a <= 0) throw new Error('Amount must be greater than zero.');

  switch (transactionType) {
    case 'withdrawal':
      return { cash_delta: -a, float_delta: a, airtime_delta: 0 };
    case 'deposit':
    case 'send_money':
      return { cash_delta: a, float_delta: -a, airtime_delta: 0 };
    case 'airtime':
      return { cash_delta: a, float_delta: 0, airtime_delta: -a };
    case 'bill_payment':
      return { cash_delta: a, float_delta: -a, airtime_delta: 0 };
    default:
      throw new Error('Invalid transaction type.');
  }
}

async function getSessionById(sessionId, businessId) {
  return db
    .prepare(
      `SELECT s.*, u.name as cashier_name
       FROM agent_float_sessions s
       JOIN users u ON u.id = s.cashier_id
       WHERE s.id = ? AND s.business_id = ?`
    )
    .get(sessionId, businessId);
}

async function getOpenSession(businessId, cashierId, sessionDate = getStoreToday()) {
  return db
    .prepare(
      `SELECT s.*, u.name as cashier_name
       FROM agent_float_sessions s
       JOIN users u ON u.id = s.cashier_id
       WHERE s.business_id = ? AND s.cashier_id = ? AND s.session_date = ?`
    )
    .get(businessId, cashierId, sessionDate);
}

async function sumTransactions(sessionId) {
  const row = await db
    .prepare(
      `SELECT
        COALESCE(SUM(cash_delta), 0) as cash_movement,
        COALESCE(SUM(float_delta), 0) as float_movement,
        COALESCE(SUM(CASE WHEN network = 'mtn' THEN float_delta ELSE 0 END), 0) as float_movement_mtn,
        COALESCE(SUM(CASE WHEN network = 'airtel' THEN float_delta ELSE 0 END), 0) as float_movement_airtel,
        COALESCE(SUM(airtime_delta), 0) as airtime_movement,
        COALESCE(SUM(commission), 0) as total_commission,
        COALESCE(SUM(CASE WHEN transaction_type = 'withdrawal' THEN amount ELSE 0 END), 0) as withdrawals,
        COALESCE(SUM(CASE WHEN transaction_type = 'deposit' THEN amount ELSE 0 END), 0) as deposits
       FROM agent_transactions
       WHERE session_id = ? AND deleted_at IS NULL`
    )
    .get(sessionId);

  return {
    cash_movement: roundUgx(row?.cash_movement),
    float_movement: roundUgx(row?.float_movement),
    float_movement_mtn: roundUgx(row?.float_movement_mtn),
    float_movement_airtel: roundUgx(row?.float_movement_airtel),
    airtime_movement: roundUgx(row?.airtime_movement),
    total_commission: roundUgx(row?.total_commission),
    withdrawals: roundUgx(row?.withdrawals),
    deposits: roundUgx(row?.deposits),
  };
}

async function buildSessionBalances(session) {
  const sums = await sumTransactions(session.id);
  const opening_cash = roundUgx(session.opening_cash);
  const opening_float = roundUgx(session.opening_float);
  const opening_airtime = roundUgx(session.opening_airtime);
  const float_lines_split = Number(session.float_lines_split) === 1;
  const opening_float_mtn = float_lines_split ? roundUgx(session.opening_float_mtn) : 0;
  const opening_float_airtel = float_lines_split ? roundUgx(session.opening_float_airtel) : 0;
  const current_cash = opening_cash + sums.cash_movement;
  const current_float = opening_float + sums.float_movement;
  const current_float_mtn = opening_float_mtn + sums.float_movement_mtn;
  const current_float_airtel = opening_float_airtel + sums.float_movement_airtel;
  const current_airtime = opening_airtime + sums.airtime_movement;

  return {
    session,
    float_lines_split,
    opening_cash,
    opening_float,
    opening_float_mtn,
    opening_float_airtel,
    opening_airtime,
    current_cash,
    current_float,
    current_float_mtn,
    current_float_airtel,
    current_airtime,
    expected_closing_cash: current_cash,
    expected_closing_float: current_float,
    expected_closing_float_mtn: current_float_mtn,
    expected_closing_float_airtel: current_float_airtel,
    expected_closing_airtime: current_airtime,
    total_withdrawals: sums.withdrawals,
    total_deposits: sums.deposits,
    total_commission: sums.total_commission,
    ...sums,
  };
}

async function openSession(businessId, cashierId, payload) {
  const { opening_cash, opening_airtime, session_date } = payload;
  const cash = roundUgx(opening_cash);
  const airtime = roundUgx(opening_airtime);
  const hasLines =
    payload.opening_float_mtn !== undefined || payload.opening_float_airtel !== undefined;
  const openingMtn = hasLines ? roundUgx(payload.opening_float_mtn) : 0;
  const openingAirtel = hasLines ? roundUgx(payload.opening_float_airtel) : 0;
  const floatAmt = hasLines ? openingMtn + openingAirtel : roundUgx(payload.opening_float);
  const floatLinesSplit = hasLines ? 1 : 0;
  if (cash < 0 || floatAmt < 0 || openingMtn < 0 || openingAirtel < 0 || airtime < 0) {
    throw new Error('Opening cash, MTN float, Airtel float, and airtime float cannot be negative.');
  }

  const date = session_date || getStoreToday();
  const existing = await getOpenSession(businessId, cashierId, date);
  if (existing) {
    throw new Error('A float session already exists for today. Use the existing session or ask a supervisor.');
  }

  const id = newId('afs');
  await db
    .prepare(
      `INSERT INTO agent_float_sessions (
        id, business_id, cashier_id, session_date,
        opening_cash, opening_float, opening_float_mtn, opening_float_airtel, float_lines_split,
        opening_airtime, status, opened_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', datetime('now'), datetime('now'), datetime('now'))`
    )
    .run(
      id,
      businessId,
      cashierId,
      date,
      cash,
      floatAmt,
      openingMtn,
      openingAirtel,
      floatLinesSplit,
      airtime
    );

  return getSessionById(id, businessId);
}

async function recordTransaction(session, userId, payload) {
  if (session.status !== 'open') {
    throw new Error('Session is closed. Open a new day’s float to record transactions.');
  }

  const type = String(payload.transaction_type || '').toLowerCase();
  const network = String(payload.network || '').toLowerCase();
  if (!TX_TYPES.includes(type)) throw new Error('Invalid transaction type.');
  if (!NETWORKS.includes(network)) throw new Error('Network must be mtn or airtel.');

  const amount = roundUgx(payload.amount);
  const commission = roundUgx(payload.commission || 0);
  const { cash_delta, float_delta, airtime_delta } = deltasForType(type, amount);

  const id = newId('atx');
  await db
    .prepare(
      `INSERT INTO agent_transactions (
        id, session_id, business_id, cashier_id, transaction_type, network,
        amount, commission, cash_delta, float_delta, airtime_delta,
        customer_name, customer_phone, reference, notes, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
    )
    .run(
      id,
      session.id,
      session.business_id,
      userId,
      type,
      network,
      amount,
      commission,
      cash_delta,
      float_delta,
      airtime_delta,
      payload.customer_name || null,
      payload.customer_phone || null,
      payload.reference || null,
      payload.notes || null
    );

  return db
    .prepare(
      `SELECT t.*, u.name as cashier_name
       FROM agent_transactions t
       JOIN users u ON u.id = t.cashier_id
       WHERE t.id = ?`
    )
    .get(id);
}

async function listTransactions(sessionId, { limit = 100 } = {}) {
  return db
    .prepare(
      `SELECT t.*, u.name as cashier_name
       FROM agent_transactions t
       JOIN users u ON u.id = t.cashier_id
       WHERE t.session_id = ? AND t.deleted_at IS NULL
       ORDER BY t.created_at DESC
       LIMIT ?`
    )
    .all(sessionId, parseInt(limit, 10));
}

async function closeSession(session, userId, payload) {
  const balances = await buildSessionBalances(session);
  const actualCash = roundUgx(payload.closing_cash_actual);
  const actualAirtime =
    payload.closing_airtime_actual === undefined ||
    payload.closing_airtime_actual === null ||
    payload.closing_airtime_actual === ''
      ? balances.expected_closing_airtime
      : roundUgx(payload.closing_airtime_actual);

  let actualFloat;
  let actualFloatMtn = null;
  let actualFloatAirtel = null;
  let float_mtn_variance = 0;
  let float_airtel_variance = 0;

  if (balances.float_lines_split) {
    if (payload.closing_float_mtn_actual === undefined || payload.closing_float_airtel_actual === undefined) {
      throw new Error('Count the MTN float and the Airtel float separately.');
    }
    actualFloatMtn = roundUgx(payload.closing_float_mtn_actual);
    actualFloatAirtel = roundUgx(payload.closing_float_airtel_actual);
    if (actualFloatMtn < 0 || actualFloatAirtel < 0) {
      throw new Error('MTN and Airtel counts cannot be negative.');
    }
    actualFloat = actualFloatMtn + actualFloatAirtel;
    float_mtn_variance = actualFloatMtn - balances.expected_closing_float_mtn;
    float_airtel_variance = actualFloatAirtel - balances.expected_closing_float_airtel;
  } else {
    if (payload.closing_float_actual === undefined) {
      throw new Error('Actual mobile money count is required.');
    }
    actualFloat = roundUgx(payload.closing_float_actual);
  }

  const cash_variance = actualCash - balances.expected_closing_cash;
  const float_variance = actualFloat - balances.expected_closing_float;
  const airtime_variance = actualAirtime - balances.expected_closing_airtime;

  await db
    .prepare(
      `UPDATE agent_float_sessions SET
        status = 'closed',
        closing_cash_actual = ?,
        closing_float_actual = ?,
        closing_float_mtn_actual = ?,
        closing_float_airtel_actual = ?,
        closing_airtime_actual = ?,
        cash_variance = ?,
        float_variance = ?,
        float_mtn_variance = ?,
        float_airtel_variance = ?,
        airtime_variance = ?,
        notes = COALESCE(?, notes),
        closed_at = datetime('now'),
        updated_at = datetime('now')
       WHERE id = ? AND business_id = ?`
    )
    .run(
      actualCash,
      actualFloat,
      actualFloatMtn,
      actualFloatAirtel,
      actualAirtime,
      cash_variance,
      float_variance,
      float_mtn_variance,
      float_airtel_variance,
      airtime_variance,
      payload.notes || null,
      session.id,
      session.business_id
    );

  return {
    ...(await buildSessionBalances(await getSessionById(session.id, session.business_id))),
    closing_cash_actual: actualCash,
    closing_float_actual: actualFloat,
    closing_float_mtn_actual: actualFloatMtn,
    closing_float_airtel_actual: actualFloatAirtel,
    closing_airtime_actual: actualAirtime,
    cash_variance,
    float_variance,
    float_mtn_variance,
    float_airtel_variance,
    airtime_variance,
  };
}

/**
 * Assign an already-open combined float onto the MTN and Airtel lines.
 * The two amounts must add up to the current combined float.
 * opening_cash, opening_float, and saved transactions are not rewritten.
 */
async function splitFloatLines(session, { float_mtn, float_airtel }) {
  if (session.status !== 'open') {
    throw new Error('Session is closed.');
  }

  const before = await buildSessionBalances(session);
  const mtnNow = roundUgx(float_mtn);
  const airtelNow = roundUgx(float_airtel);
  if (mtnNow < 0 || airtelNow < 0) {
    throw new Error('MTN and Airtel floats cannot be negative.');
  }
  if (mtnNow + airtelNow !== before.current_float) {
    throw new Error(
      `MTN and Airtel must add up to the current mobile money float (UGX ${before.current_float.toLocaleString()}). Cash at hand was not changed.`
    );
  }

  const openingMtn = roundUgx(mtnNow - before.float_movement_mtn);
  const openingAirtel = roundUgx(airtelNow - before.float_movement_airtel);
  if (openingMtn < 0 || openingAirtel < 0 || openingMtn + openingAirtel !== before.opening_float) {
    throw new Error(
      'Those amounts do not match transactions already saved on each line. Nothing was changed.'
    );
  }

  await db
    .prepare(
      `UPDATE agent_float_sessions SET
        opening_float_mtn = ?,
        opening_float_airtel = ?,
        float_lines_split = 1,
        updated_at = datetime('now')
       WHERE id = ? AND business_id = ? AND status = 'open'`
    )
    .run(openingMtn, openingAirtel, session.id, session.business_id);

  return buildSessionBalances(await getSessionById(session.id, session.business_id));
}

async function softDeleteTransaction(txId, businessId, deletedBy, role) {
  if (!['admin', 'manager'].includes(role)) {
    throw new Error('Only admin or manager can void agent transactions.');
  }
  const tx = await db
    .prepare(`SELECT id FROM agent_transactions WHERE id = ? AND business_id = ? AND deleted_at IS NULL`)
    .get(txId, businessId);
  if (!tx) throw new Error('Transaction not found.');

  await db
    .prepare(
      `UPDATE agent_transactions SET deleted_at = datetime('now'), deleted_by = ? WHERE id = ? AND business_id = ?`
    )
    .run(deletedBy, txId, businessId);
}

module.exports = {
  TX_TYPES,
  NETWORKS,
  deltasForType,
  getOpenSession,
  getSessionById,
  buildSessionBalances,
  openSession,
  recordTransaction,
  listTransactions,
  closeSession,
  splitFloatLines,
  softDeleteTransaction,
};
