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
      'get_supplier_invoice', 'get_transaction', 'list_cards', 'list_cash_flow_categories',
      'list_client_invoices', 'list_clients', 'list_credit_notes', 'list_labels', 'list_memberships',
      'list_payment_links', 'list_products', 'list_quotes', 'list_requests',
      'list_supplier_invoices', 'list_teams', 'list_transactions',
    ],
    writes: [
      'approve_request', 'change_card_status', 'create_card', 'create_client_invoice', 'create_transfer_request',
      'create_multi_transfer_request', 'decline_request', 'delete_client', 'mark_client_invoice_as_paid',
      'modify_transaction_cash_flow_category', 'remove_transaction_attachment', 'request_attachment_upload',
      'send_client_invoice', 'send_quote', 'update_card', 'update_client', 'upload_attachment',
      'run_ocr', 'change_client_invoice_status', 'update_client_invoice', 'create_quote', 'update_quote', 'delete_quote',
      'create_credit_note', 'create_client', 'delete_client_invoice', 'create_product', 'create_membership', 'create_cash_flow_category',
      'create_payment_link', 'change_supplier_invoice_status', 'create_team', 'create_card_request', 'confirm_organization', 'send_money',
      // Reads by their name, opened by « get_* » and « list_* » until 25/12: not needed, or nobody has read what they do.
      'get_business_summary', 'get_draft_organization', 'get_registration_requirements', 'list_accounts', 'list_bank_accounts',
      'list_companies', 'list_reminders', 'list_stakeholders', 'list_user_organizations',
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
      'dolibarr_raw_api', 'test_connection', 'resolve_product_ref', 'set_entity', 'create_user', 'update_user', 'delete_user',
      'create_customer', 'update_customer', 'delete_customer', 'create_product', 'update_product', 'delete_product',
      'create_invoice', 'update_invoice', 'delete_invoice', 'create_invoice_draft', 'add_invoice_line', 'update_invoice_line',
      'delete_invoice_line', 'set_invoice_project', 'validate_invoice', 'create_order', 'update_order', 'delete_order',
      'create_contact', 'update_contact', 'delete_contact', 'create_project', 'update_project', 'delete_project',
      'create_supplier_invoice', 'upload_document', 'validate_supplier_invoice', 'pay_customer_invoice', 'pay_supplier_invoice',
      'create_salary', 'pay_salary', 'create_social_charge', 'pay_social_charge',
    ],
  },
  swing: {
    reads: [
      'get_current_state', 'get_recent_decisions', 'get_session', 'get_task_detail', 'get_timeline', 'get_wiki_page',
      'list_my_tasks', 'list_projects', 'list_sessions', 'list_sprints', 'search_wiki',
    ],
    writes: [
      'add_comment', 'add_project_member', 'claim_task', 'close_sprint', 'create_project', 'create_sprint', 'create_task',
      'create_wiki_page', 'import_confluence_space', 'invite_user', 'link_wiki_page', 'mark_step', 'move_task', 'record_decision',
      'set_next_action', 'set_session_work_item', 'update_plan', 'update_status', 'update_task', 'update_wiki_page',
      // A prompt that tells the reader to resume work: not a read the turn needs.
      'get_rehydration_prompt',
    ],
  },
  office365: { reads: ['mail_recent', 'mail_search', 'mail_open', 'calendar_upcoming'], writes: [] },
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
