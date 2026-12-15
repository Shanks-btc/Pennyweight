//! pennyweight_vault: an agent's budget, enforced by the chain.
//! The owner puts tokens in a vault and names an agent key. The agent can only pay a registered
//! tool its registered price, within the caps, to the sellers the owner listed, until the budget
//! expires or is stopped. The owner can take the money back at any time.
//!
//! Budget account: PDA ["budget", owner, id u64 le], 411 bytes
//!   0 tag "PWBUDGT1" | 8 owner | 40 id | 48 agent | 80 mint | 112 total_cap | 120 per_call_cap |
//!   128 spent | 136 call_count | 144 expires_at | 152 killed | 153 seller_count |
//!   154 sellers[8] | 410 bump
//! Its vault is the associated token account of the Budget address for the budget's mint.
//!
//! Instruction data (first byte is the instruction):
//!   0 create_budget  id u64, agent[32], total u64, per_call u64, expires i64, n u8, sellers[n*32]
//!                    [owner s w, budget w, mint, vault w, token, ata program, system]
//!   1 deposit  amount u64   [owner s, budget, mint, owner_token w, vault w, token]
//!   2 pay      amount u64   [agent s, budget w, mint, vault w, tool, payee_token w, token]
//!   3 kill                  [owner or agent s, budget w]
//!   4 resume                [owner s, budget w]
//!   5 withdraw_and_close    [owner s w, budget w, mint, vault w, owner_token w, token]

use solana_program::{
    account_info::AccountInfo,
    clock::Clock,
    entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction},
    msg,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    pubkey,
    pubkey::Pubkey,
    rent::Rent,
    sysvar::Sysvar,
};

pub const TOKEN_PROGRAM_ID: Pubkey = pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const ATA_PROGRAM_ID: Pubkey = pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
pub const SYSTEM_PROGRAM_ID: Pubkey = pubkey!("11111111111111111111111111111111");
/// The only registry this vault trusts (the devnet deployment of pennyweight_registry).
pub const REGISTRY_ID: Pubkey = pubkey!("5fhJy9rreM36XM7jeob5AWkXNF3NbjNmPgYa2egNUvQ7");

pub const BUDGET_LEN: usize = 411;
pub const BUDGET_TAG: [u8; 8] = *b"PWBUDGT1";
pub const MAX_SELLERS: usize = 8;
const TOOL_LEN: usize = 138;
const TOOL_TAG: [u8; 8] = *b"PWTOOL01";
const MINT_LEN: usize = 82;
const TOKEN_ACCOUNT_LEN: usize = 165;

#[derive(Debug, Clone, Copy)]
#[repr(u32)]
pub enum VaultError {
    InvalidInstruction = 6000,
    InvalidAccount,    // 6001
    Unauthorized,      // 6002
    InvalidCaps,       // 6003
    InvalidExpiry,     // 6004
    InvalidSellerList, // 6005
    InvalidAgent,      // 6006
    Killed,            // 6007
    BudgetExpired,     // 6008
    UnknownTool,       // 6009
    MintMismatch,      // 6010
    PayeeNotAllowed,   // 6011
    InvalidAmount,     // 6012
    OverPerCallCap,    // 6013
    OverTotalCap,      // 6014
    InsufficientVault, // 6015
}

fn refuse(e: VaultError) -> ProgramError {
    msg!("PW_REFUSED {:?}", e);
    ProgramError::Custom(e as u32)
}

struct Budget {
    owner: Pubkey,
    id: u64,
    agent: Pubkey,
    mint: Pubkey,
    total_cap: u64,
    per_call_cap: u64,
    spent: u64,
    call_count: u64,
    expires_at: i64,
    killed: bool,
    seller_count: u8,
    sellers: [Pubkey; MAX_SELLERS],
    bump: u8,
}

fn key_at(d: &[u8], at: usize) -> Pubkey {
    Pubkey::new_from_array(d[at..at + 32].try_into().unwrap())
}
fn u64_at(d: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(d[at..at + 8].try_into().unwrap())
}

impl Budget {
    /// A budget is genuine only if this program owns it, it has the right size and tag, and its
    /// own fields derive its address.
    fn load(program_id: &Pubkey, account: &AccountInfo) -> Result<Budget, ProgramError> {
        if account.owner != program_id || account.data_len() != BUDGET_LEN {
            return Err(refuse(VaultError::InvalidAccount));
        }
        let d = account.try_borrow_data()?;
        if d[0..8] != BUDGET_TAG {
            return Err(refuse(VaultError::InvalidAccount));
        }
        let mut sellers = [Pubkey::default(); MAX_SELLERS];
        for (i, s) in sellers.iter_mut().enumerate() {
            *s = key_at(&d, 154 + 32 * i);
        }
        let b = Budget {
            owner: key_at(&d, 8),
            id: u64_at(&d, 40),
            agent: key_at(&d, 48),
            mint: key_at(&d, 80),
            total_cap: u64_at(&d, 112),
            per_call_cap: u64_at(&d, 120),
            spent: u64_at(&d, 128),
            call_count: u64_at(&d, 136),
            expires_at: i64::from_le_bytes(d[144..152].try_into().unwrap()),
            killed: d[152] != 0,
            seller_count: d[153],
            sellers,
            bump: d[410],
        };
        let derived = Pubkey::create_program_address(&[b"budget", b.owner.as_ref(), &b.id.to_le_bytes(), &[b.bump]], program_id)
            .map_err(|_| refuse(VaultError::InvalidAccount))?;
        if derived != *account.key || b.seller_count as usize > MAX_SELLERS {
            return Err(refuse(VaultError::InvalidAccount));
        }
        Ok(b)
    }

    fn store(&self, account: &AccountInfo) -> ProgramResult {
        let mut d = account.try_borrow_mut_data()?;
        d[0..8].copy_from_slice(&BUDGET_TAG);
        d[8..40].copy_from_slice(self.owner.as_ref());
        d[40..48].copy_from_slice(&self.id.to_le_bytes());
        d[48..80].copy_from_slice(self.agent.as_ref());
        d[80..112].copy_from_slice(self.mint.as_ref());
        d[112..120].copy_from_slice(&self.total_cap.to_le_bytes());
        d[120..128].copy_from_slice(&self.per_call_cap.to_le_bytes());
        d[128..136].copy_from_slice(&self.spent.to_le_bytes());
        d[136..144].copy_from_slice(&self.call_count.to_le_bytes());
        d[144..152].copy_from_slice(&self.expires_at.to_le_bytes());
        d[152] = self.killed as u8;
        d[153] = self.seller_count;
        for (i, s) in self.sellers.iter().enumerate() {
            d[154 + 32 * i..186 + 32 * i].copy_from_slice(s.as_ref());
        }
        d[410] = self.bump;
        Ok(())
    }
}

struct TokenAccount {
    mint: Pubkey,
    owner: Pubkey,
    amount: u64,
}

/// An initialised, unfrozen account of the classic token program, or nothing.
fn token_account(account: &AccountInfo) -> Option<TokenAccount> {
    if account.owner != &TOKEN_PROGRAM_ID || account.data_len() != TOKEN_ACCOUNT_LEN {
        return None;
    }
    let d = account.try_borrow_data().ok()?;
    if d[108] != 1 {
        return None;
    }
    Some(TokenAccount { mint: key_at(&d, 0), owner: key_at(&d, 32), amount: u64_at(&d, 64) })
}

fn mint_decimals(mint: &AccountInfo) -> Result<u8, ProgramError> {
    if mint.owner != &TOKEN_PROGRAM_ID || mint.data_len() != MINT_LEN {
        return Err(refuse(VaultError::MintMismatch));
    }
    let d = mint.try_borrow_data()?;
    if d[45] != 1 {
        return Err(refuse(VaultError::MintMismatch));
    }
    Ok(d[44])
}

fn ata_address(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[owner.as_ref(), TOKEN_PROGRAM_ID.as_ref(), mint.as_ref()], &ATA_PROGRAM_ID).0
}

/// The budget's own vault: the right address and the right contents.
fn load_vault(budget: &AccountInfo, mint: &Pubkey, vault: &AccountInfo) -> Result<TokenAccount, ProgramError> {
    if *vault.key != ata_address(budget.key, mint) {
        return Err(refuse(VaultError::InvalidAccount));
    }
    match token_account(vault) {
        Some(t) if t.mint == *mint && t.owner == *budget.key => Ok(t),
        _ => Err(refuse(VaultError::InvalidAccount)),
    }
}

fn distinct(accounts: &[AccountInfo]) -> ProgramResult {
    for (i, a) in accounts.iter().enumerate() {
        if accounts[i + 1..].iter().any(|b| b.key == a.key) {
            return Err(refuse(VaultError::InvalidAccount));
        }
    }
    Ok(())
}

fn need_signer(account: &AccountInfo) -> ProgramResult {
    if account.is_signer {
        Ok(())
    } else {
        Err(ProgramError::MissingRequiredSignature)
    }
}

fn need_program(account: &AccountInfo, id: &Pubkey) -> ProgramResult {
    if account.key == id {
        Ok(())
    } else {
        Err(refuse(VaultError::InvalidAccount))
    }
}

fn amount_arg(args: &[u8]) -> Result<u64, ProgramError> {
    Ok(u64::from_le_bytes(args.try_into().map_err(|_| refuse(VaultError::InvalidInstruction))?))
}

solana_program::entrypoint!(process_instruction);

pub fn process_instruction(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let (tag, args) = data.split_first().ok_or_else(|| refuse(VaultError::InvalidInstruction))?;
    distinct(accounts)?;
    match *tag {
        0 => create_budget(program_id, accounts, args),
        1 => deposit(program_id, accounts, args),
        2 => pay(program_id, accounts, args),
        3 if args.is_empty() => set_killed(program_id, accounts, true),
        4 if args.is_empty() => set_killed(program_id, accounts, false),
        5 if args.is_empty() => withdraw_and_close(program_id, accounts),
        _ => Err(refuse(VaultError::InvalidInstruction)),
    }
}

fn create_budget(program_id: &Pubkey, accounts: &[AccountInfo], args: &[u8]) -> ProgramResult {
    let [owner, budget, mint, vault, token, ata_program, system] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    const HEAD: usize = 8 + 32 + 8 + 8 + 8 + 1;
    if args.len() < HEAD {
        return Err(refuse(VaultError::InvalidInstruction));
    }
    let id = u64_at(args, 0);
    let agent = key_at(args, 8);
    let total_cap = u64_at(args, 40);
    let per_call_cap = u64_at(args, 48);
    let expires_at = i64::from_le_bytes(args[56..64].try_into().unwrap());
    let count = args[64] as usize;

    need_signer(owner)?;
    need_program(token, &TOKEN_PROGRAM_ID)?;
    need_program(ata_program, &ATA_PROGRAM_ID)?;
    need_program(system, &SYSTEM_PROGRAM_ID)?;
    mint_decimals(mint)?;
    if total_cap == 0 || per_call_cap == 0 || per_call_cap > total_cap {
        return Err(refuse(VaultError::InvalidCaps));
    }
    if expires_at <= Clock::get()?.unix_timestamp {
        return Err(refuse(VaultError::InvalidExpiry));
    }
    if count == 0 || count > MAX_SELLERS || args.len() != HEAD + 32 * count {
        return Err(refuse(VaultError::InvalidSellerList));
    }
    let mut sellers = [Pubkey::default(); MAX_SELLERS];
    for i in 0..count {
        let seller = key_at(args, HEAD + 32 * i);
        if seller == Pubkey::default() || sellers[..i].contains(&seller) {
            return Err(refuse(VaultError::InvalidSellerList));
        }
        sellers[i] = seller;
    }
    // The session key is a different key from the owner's, so it can be thrown away.
    if agent == *owner.key || agent == Pubkey::default() {
        return Err(refuse(VaultError::InvalidAgent));
    }
    let (address, bump) = Pubkey::find_program_address(&[b"budget", owner.key.as_ref(), &id.to_le_bytes()], program_id);
    if address != *budget.key || *vault.key != ata_address(budget.key, mint.key) {
        return Err(refuse(VaultError::InvalidAccount));
    }
    // An existing budget is never overwritten: its caps and sellers are fixed for its life.
    if budget.owner != &SYSTEM_PROGRAM_ID || !budget.data_is_empty() {
        return Err(ProgramError::AccountAlreadyInitialized);
    }

    let id_bytes = id.to_le_bytes();
    let seeds: &[&[u8]] = &[b"budget", owner.key.as_ref(), &id_bytes, &[bump]];
    create_pda(owner, budget, system, program_id, BUDGET_LEN, seeds)?;

    // CreateIdempotent: an address someone else already opened for this budget is just as good.
    let open_vault = Instruction {
        program_id: ATA_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(*owner.key, true),
            AccountMeta::new(*vault.key, false),
            AccountMeta::new_readonly(*budget.key, false),
            AccountMeta::new_readonly(*mint.key, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
            AccountMeta::new_readonly(TOKEN_PROGRAM_ID, false),
        ],
        data: vec![1],
    };
    invoke(&open_vault, &[owner.clone(), vault.clone(), budget.clone(), mint.clone(), system.clone(), token.clone(), ata_program.clone()])?;

    Budget {
        owner: *owner.key,
        id,
        agent,
        mint: *mint.key,
        total_cap,
        per_call_cap,
        spent: 0,
        call_count: 0,
        expires_at,
        killed: false,
        seller_count: count as u8,
        sellers,
        bump,
    }
    .store(budget)
}

fn deposit(program_id: &Pubkey, accounts: &[AccountInfo], args: &[u8]) -> ProgramResult {
    let [owner, budget, mint, owner_token, vault, token] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let amount = amount_arg(args)?;
    need_signer(owner)?;
    let b = Budget::load(program_id, budget)?;
    if *owner.key != b.owner {
        return Err(refuse(VaultError::Unauthorized));
    }
    need_program(token, &TOKEN_PROGRAM_ID)?;
    if *mint.key != b.mint {
        return Err(refuse(VaultError::MintMismatch));
    }
    let decimals = mint_decimals(mint)?;
    load_vault(budget, &b.mint, vault)?;
    match token_account(owner_token) {
        Some(t) if t.mint != b.mint => return Err(refuse(VaultError::MintMismatch)),
        Some(t) if t.owner == *owner.key => {}
        _ => return Err(refuse(VaultError::InvalidAccount)),
    }
    if amount == 0 {
        return Err(refuse(VaultError::InvalidAmount));
    }
    let ix = transfer_checked(owner_token.key, mint.key, vault.key, owner.key, amount, decimals);
    invoke(&ix, &[owner_token.clone(), mint.clone(), vault.clone(), owner.clone(), token.clone()])
}

fn pay(program_id: &Pubkey, accounts: &[AccountInfo], args: &[u8]) -> ProgramResult {
    let [agent, budget, mint, vault, tool, payee_token, token] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let amount = amount_arg(args)?;
    need_signer(agent)?;
    let mut b = Budget::load(program_id, budget)?;
    if *agent.key != b.agent {
        return Err(refuse(VaultError::Unauthorized));
    }
    need_program(token, &TOKEN_PROGRAM_ID)?;
    if b.killed {
        return Err(refuse(VaultError::Killed));
    }
    if Clock::get()?.unix_timestamp >= b.expires_at {
        return Err(refuse(VaultError::BudgetExpired));
    }

    // The tool: written by the registry program, at the address its own fields derive, and active.
    if tool.owner != &REGISTRY_ID || tool.data_len() != TOOL_LEN {
        return Err(refuse(VaultError::UnknownTool));
    }
    let (seller, payee, tool_mint, price) = {
        let d = tool.try_borrow_data()?;
        if d[0..8] != TOOL_TAG {
            return Err(refuse(VaultError::UnknownTool));
        }
        let derived = Pubkey::create_program_address(&[b"tool", &d[8..40], &d[40..56], &d[137..138]], &REGISTRY_ID)
            .map_err(|_| refuse(VaultError::UnknownTool))?;
        if derived != *tool.key || d[128] != 1 {
            return Err(refuse(VaultError::UnknownTool));
        }
        (key_at(&d, 8), key_at(&d, 56), key_at(&d, 88), u64_at(&d, 120))
    };
    if !b.sellers[..b.seller_count as usize].contains(&seller) {
        return Err(refuse(VaultError::UnknownTool));
    }
    if tool_mint != b.mint || *mint.key != b.mint {
        return Err(refuse(VaultError::MintMismatch));
    }
    let decimals = mint_decimals(mint)?;
    match token_account(payee_token) {
        Some(t) if t.owner == payee && t.mint == b.mint => {}
        _ => return Err(refuse(VaultError::PayeeNotAllowed)),
    }
    if amount != price {
        return Err(refuse(VaultError::InvalidAmount));
    }
    if amount > b.per_call_cap {
        return Err(refuse(VaultError::OverPerCallCap));
    }
    let spent = match b.spent.checked_add(amount) {
        Some(s) if s <= b.total_cap => s,
        _ => return Err(refuse(VaultError::OverTotalCap)),
    };
    let held = load_vault(budget, &b.mint, vault)?;
    if held.amount < amount {
        return Err(refuse(VaultError::InsufficientVault));
    }

    // Record first, then move. If the transfer fails the whole transaction is undone.
    b.spent = spent;
    b.call_count = b.call_count.checked_add(1).ok_or(ProgramError::ArithmeticOverflow)?;
    b.store(budget)?;
    let ix = transfer_checked(vault.key, mint.key, payee_token.key, budget.key, amount, decimals);
    let id_bytes = b.id.to_le_bytes();
    invoke_signed(
        &ix,
        &[vault.clone(), mint.clone(), payee_token.clone(), budget.clone(), token.clone()],
        &[&[b"budget", b.owner.as_ref(), &id_bytes, &[b.bump]]],
    )?;
    msg!("PW_PAY amount={} spent={} calls={}", amount, b.spent, b.call_count);
    Ok(())
}

fn set_killed(program_id: &Pubkey, accounts: &[AccountInfo], killed: bool) -> ProgramResult {
    let [signer, budget] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    need_signer(signer)?;
    let mut b = Budget::load(program_id, budget)?;
    // Either key may stop the budget; only the owner may start it again.
    if *signer.key != b.owner && !(killed && *signer.key == b.agent) {
        return Err(refuse(VaultError::Unauthorized));
    }
    b.killed = killed;
    b.store(budget)
}

fn withdraw_and_close(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let [owner, budget, mint, vault, owner_token, token] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    need_signer(owner)?;
    let b = Budget::load(program_id, budget)?;
    if *owner.key != b.owner {
        return Err(refuse(VaultError::Unauthorized));
    }
    need_program(token, &TOKEN_PROGRAM_ID)?;
    if *mint.key != b.mint {
        return Err(refuse(VaultError::MintMismatch));
    }
    let decimals = mint_decimals(mint)?;
    let held = load_vault(budget, &b.mint, vault)?;
    match token_account(owner_token) {
        Some(t) if t.mint != b.mint => return Err(refuse(VaultError::MintMismatch)),
        Some(t) if t.owner == *owner.key => {}
        _ => return Err(refuse(VaultError::InvalidAccount)),
    }

    let id_bytes = b.id.to_le_bytes();
    let seeds: &[&[u8]] = &[b"budget", b.owner.as_ref(), &id_bytes, &[b.bump]];
    if held.amount > 0 {
        let ix = transfer_checked(vault.key, mint.key, owner_token.key, budget.key, held.amount, decimals);
        invoke_signed(&ix, &[vault.clone(), mint.clone(), owner_token.clone(), budget.clone(), token.clone()], &[seeds])?;
    }
    let close = Instruction {
        program_id: TOKEN_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(*vault.key, false),
            AccountMeta::new(*owner.key, false),
            AccountMeta::new_readonly(*budget.key, true),
        ],
        data: vec![9],
    };
    invoke_signed(&close, &[vault.clone(), owner.clone(), budget.clone(), token.clone()], &[seeds])?;

    // Close the Budget: return its rent, wipe it and hand it back to the system program.
    let total = owner.lamports().checked_add(budget.lamports()).ok_or(ProgramError::ArithmeticOverflow)?;
    **owner.try_borrow_mut_lamports()? = total;
    **budget.try_borrow_mut_lamports()? = 0;
    budget.try_borrow_mut_data()?.fill(0);
    budget.assign(&SYSTEM_PROGRAM_ID);
    budget.resize(0)?;
    Ok(())
}

fn transfer_checked(source: &Pubkey, mint: &Pubkey, destination: &Pubkey, authority: &Pubkey, amount: u64, decimals: u8) -> Instruction {
    let mut data = Vec::with_capacity(10);
    data.push(12);
    data.extend_from_slice(&amount.to_le_bytes());
    data.push(decimals);
    Instruction {
        program_id: TOKEN_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(*source, false),
            AccountMeta::new_readonly(*mint, false),
            AccountMeta::new(*destination, false),
            AccountMeta::new_readonly(*authority, true),
        ],
        data,
    }
}

/// Creates a program account at a PDA. Works even if someone sent lamports to the address first,
/// which would otherwise block `create_account` for ever.
fn create_pda<'a>(
    payer: &AccountInfo<'a>,
    target: &AccountInfo<'a>,
    system: &AccountInfo<'a>,
    owner: &Pubkey,
    len: usize,
    seeds: &[&[u8]],
) -> ProgramResult {
    let need = Rent::get()?.minimum_balance(len);
    let have = target.lamports();
    if have == 0 {
        let mut data = Vec::with_capacity(52);
        data.extend_from_slice(&0u32.to_le_bytes());
        data.extend_from_slice(&need.to_le_bytes());
        data.extend_from_slice(&(len as u64).to_le_bytes());
        data.extend_from_slice(owner.as_ref());
        let ix = Instruction {
            program_id: SYSTEM_PROGRAM_ID,
            accounts: vec![AccountMeta::new(*payer.key, true), AccountMeta::new(*target.key, true)],
            data,
        };
        return invoke_signed(&ix, &[payer.clone(), target.clone(), system.clone()], &[seeds]);
    }
    if need > have {
        let mut data = Vec::with_capacity(12);
        data.extend_from_slice(&2u32.to_le_bytes());
        data.extend_from_slice(&(need - have).to_le_bytes());
        let ix = Instruction {
            program_id: SYSTEM_PROGRAM_ID,
            accounts: vec![AccountMeta::new(*payer.key, true), AccountMeta::new(*target.key, false)],
            data,
        };
        invoke(&ix, &[payer.clone(), target.clone(), system.clone()])?;
    }
    let mut allocate = 8u32.to_le_bytes().to_vec();
    allocate.extend_from_slice(&(len as u64).to_le_bytes());
    let mut assign = 1u32.to_le_bytes().to_vec();
    assign.extend_from_slice(owner.as_ref());
    for data in [allocate, assign] {
        let ix = Instruction { program_id: SYSTEM_PROGRAM_ID, accounts: vec![AccountMeta::new(*target.key, true)], data };
        invoke_signed(&ix, &[target.clone(), system.clone()], &[seeds])?;
    }
    Ok(())
}
