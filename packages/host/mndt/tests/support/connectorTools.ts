/** The tool names each server publishes today, writes included. */
export const CONNECTOR_TOOLS: Record<string, { reads: readonly string[]; writes: readonly string[] }> = {
  approvals: {
    reads: [
      'request_approval', 'propose_agent', 'propose_context', 'propose_schedule', 'propose_memory', 'propose_memory_scope',
      'ask_peers', 'list_pending_approvals', 'read_approval',
    ],
    // A turn may ask a person, never decide for them.
    // propose_connection is served where members connect their own accounts, and not opened by the catalog yet.
    writes: ['decide_approval', 'propose_connection'],
  },
  qonto: {
    reads: [
      'get_authenticated_membership', 'get_client', 'get_client_invoice', 'get_credit_note', 'get_organization',
      'get_payment_link', 'get_qonto_public_pricing', 'get_quote', 'get_subscription',
      'get_supplier_invoice', 'get_transaction', 'list_bank_accounts', 'list_cards', 'list_cash_flow_categories',
      'list_client_invoices', 'list_clients', 'list_credit_notes', 'list_labels', 'list_memberships',
      'list_payment_links', 'list_products', 'list_quotes', 'list_requests',
      'list_supplier_invoices', 'list_teams', 'list_transactions',
    ],
    writes: [
      'approve_request', 'change_card_status', 'create_card', 'create_client_invoice', 'create_transfer_request',
      'create_multi_transfer_request', 'decline_request', 'delete_client', 'mark_client_invoice_as_paid',
      'modify_transaction_cash_flow_category', 'remove_transaction_attachment', 'request_attachment_upload',
      'send_client_invoice', 'send_quote', 'update_card', 'update_client', 'upload_attachment',
      // Read-only, but they hand out presigned download URLs: kept out on purpose.
      'get_attachment', 'get_statement', 'list_statements', 'list_transaction_attachments',
    ],
  },
  dolibarr: {
    reads: [
      'get_contact_by_id', 'get_contacts', 'get_customer_by_id', 'get_customers', 'get_invoice_by_id', 'get_invoices',
      'get_order_by_id', 'get_orders', 'get_product_by_id', 'get_products', 'get_project_by_id', 'get_projects',
      'get_status', 'get_user_by_id', 'get_users', 'list_entities', 'search_customers', 'search_products_by_label',
      'search_products_by_ref', 'search_projects',
    ],
    writes: [
      'dolibarr_raw_api', 'add_invoice_line', 'create_invoice', 'create_invoice_draft', 'create_supplier_invoice',
      'delete_invoice', 'pay_customer_invoice', 'pay_salary', 'pay_supplier_invoice', 'set_entity',
      'set_invoice_project', 'update_customer', 'upload_document', 'validate_invoice', 'validate_supplier_invoice',
    ],
  },
  swing: {
    reads: [
      'get_current_state', 'get_recent_decisions', 'get_session', 'get_task_detail', 'get_timeline', 'get_wiki_page',
      'list_my_tasks', 'list_projects', 'list_sessions', 'list_sprints', 'search_wiki',
    ],
    writes: [
      'add_comment', 'claim_task', 'close_sprint', 'create_task', 'create_wiki_page', 'invite_user', 'mark_step',
      'move_task', 'record_decision', 'update_status', 'update_task', 'update_wiki_page',
      // A prompt that tells the reader to resume work: not a read the turn needs.
      'get_rehydration_prompt',
    ],
  },
  office365: { reads: ['mail_recent', 'mail_search', 'calendar_upcoming'], writes: [] },
  machine: {
    reads: ['machine_browser_open', 'machine_browser_read', 'machine_browser_screenshot', 'machine_close'],
    // Any of them can send, pay or publish, and no card is bound to what it does.
    writes: [
      'machine_browser_click', 'machine_browser_type', 'machine_browser_submit', 'machine_desktop_open', 'machine_desktop_click',
      'machine_desktop_type', 'machine_desktop_key', 'machine_desktop_screenshot', 'machine_desktop_submit',
      'machine_request_approval', 'machine_await_approval', 'machine_terminal_run',
    ],
  },
}
