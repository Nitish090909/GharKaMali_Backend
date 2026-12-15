// ─────────────────────────────────────────────────────────────────────────────
// Ops follow-up tasks (Visit Report spec §11/§12): one tracked record per
// thing the operations team must act on — low ratings, customer requests
// converted to tasks, visit disputes, follow-ups and missing check-outs.
// Automatic creators pass a source_key so re-runs never duplicate a task.
// ─────────────────────────────────────────────────────────────────────────────
const { OpsTask } = require('../models');

const TASK_TYPES = ['low_rating', 'customer_request', 'follow_up', 'visit_dispute', 'visit_review', 'missing_checkout', 'other'];
const TASK_STATUSES = ['open', 'in_progress', 'done', 'cancelled'];

// Create (or return the existing task for source_key). Never throws.
async function createTask(fields, { notify = true } = {}) {
  try {
    const values = {
      type: TASK_TYPES.includes(fields.type) ? fields.type : 'other',
      status: 'open',
      title: String(fields.title || 'Follow up').slice(0, 200),
      description: fields.description ? String(fields.description).slice(0, 4000) : null,
      booking_id: fields.booking_id || null,
      customer_id: fields.customer_id || null,
      gardener_id: fields.gardener_id || null,
      customer_request_id: fields.customer_request_id || null,
      attendance_id: fields.attendance_id || null,
      due_date: fields.due_date || null,
      assigned_to: fields.assigned_to || null,
      created_by: fields.created_by || null,
      source_key: fields.source_key ? String(fields.source_key).slice(0, 80) : null
    };
    let task, created = true;
    if (values.source_key) {
      [task, created] = await OpsTask.findOrCreate({ where: { source_key: values.source_key }, defaults: values });
    } else {
      task = await OpsTask.create(values);
    }
    if (created && notify) {
      require('./notification.service').notifyAdmins({
        title: '📌 New Ops Task',
        body: task.title,
        type: 'warning',
        data: { type: 'ops_task', ops_task_id: task.id, booking_id: task.booking_id || '' }
      }).catch(() => {});
    }
    return task;
  } catch (e) {
    console.error('[ops-task] create failed:', e.message);
    return null;
  }
}

module.exports = { TASK_TYPES, TASK_STATUSES, createTask };
