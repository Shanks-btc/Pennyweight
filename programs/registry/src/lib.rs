//! pennyweight_registry: the public list of paid tools.
//! A Tool account says who sells a tool, which wallet is paid, in which mint and at what price.
//! Only the seller who registered a tool can change it. The vault program reads these accounts
//! and pays exactly what they say.
//!
//! Tool account: PDA ["tool", seller, tool_id(16)], 138 bytes
//!   0 tag "PWTOOL01" | 8 seller | 40 tool_id | 56 payee | 88 mint | 120 price u64 |
//!   128 active u8 | 129 updated_at i64 | 137 bump
//!
//! Instruction data (first byte is the instruction):
//!   0 register_tool  tool_id[16] payee[32] price u64   [seller s w, tool w, mint, system]
//!   1 update_price   price u64                          [seller s, tool w]
//!   2 set_active     active u8                          [seller s, tool w]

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
pub const SYSTEM_PROGRAM_ID: Pubkey = pubkey!("11111111111111111111111111111111");

pub const TOOL_LEN: usize = 138;
pub const TOOL_TAG: [u8; 8] = *b"PWTOOL01";
const MINT_LEN: usize = 82;

#[derive(Debug, Clone, Copy)]
#[repr(u32)]
pub enum RegistryError {
    InvalidInstruction = 6100,
    InvalidAccount,
    Unauthorized,
    InvalidPrice,
    AlreadyRegistered,
}

fn refuse(e: RegistryError) -> ProgramError {
    msg!("PW_REFUSED {:?}", e);
    ProgramError::Custom(e as u32)
}

solana_program::entrypoint!(process_instruction);

pub fn process_instruction(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let (tag, args) = data.split_first().ok_or_else(|| refuse(RegistryError::InvalidInstruction))?;
    match *tag {
        0 => register_tool(program_id, accounts, args),
        1 => update_price(program_id, accounts, args),
        2 => set_active(program_id, accounts, args),
        _ => Err(refuse(RegistryError::InvalidInstruction)),
    }
}

fn distinct(accounts: &[AccountInfo]) -> ProgramResult {
    for (i, a) in accounts.iter().enumerate() {
        if accounts[i + 1..].iter().any(|b| b.key == a.key) {
            return Err(refuse(RegistryError::InvalidAccount));
        }
    }
    Ok(())
}

fn register_tool(program_id: &Pubkey, accounts: &[AccountInfo], args: &[u8]) -> ProgramResult {
    let [seller, tool, mint, system] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    distinct(accounts)?;
    if args.len() != 16 + 32 + 8 {
        return Err(refuse(RegistryError::InvalidInstruction));
    }
    let mut tool_id = [0u8; 16];
    tool_id.copy_from_slice(&args[0..16]);
    let payee = Pubkey::new_from_array(args[16..48].try_into().unwrap());
    let price = u64::from_le_bytes(args[48..56].try_into().unwrap());

    if !seller.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if *system.key != SYSTEM_PROGRAM_ID {
        return Err(refuse(RegistryError::InvalidAccount));
    }
    if mint.owner != &TOKEN_PROGRAM_ID || mint.data_len() != MINT_LEN || mint.try_borrow_data()?[45] != 1 {
        return Err(refuse(RegistryError::InvalidAccount));
    }
    if price == 0 {
        return Err(refuse(RegistryError::InvalidPrice));
    }
    let (address, bump) = Pubkey::find_program_address(&[b"tool", seller.key.as_ref(), &tool_id], program_id);
    if address != *tool.key {
        return Err(refuse(RegistryError::InvalidAccount));
    }
    if tool.owner != &SYSTEM_PROGRAM_ID || !tool.data_is_empty() {
        return Err(refuse(RegistryError::AlreadyRegistered));
    }

    let seeds: &[&[u8]] = &[b"tool", seller.key.as_ref(), &tool_id, &[bump]];
    create_pda(seller, tool, system, program_id, TOOL_LEN, seeds)?;

    let now = Clock::get()?.unix_timestamp;
    let mut d = tool.try_borrow_mut_data()?;
    d[0..8].copy_from_slice(&TOOL_TAG);
    d[8..40].copy_from_slice(seller.key.as_ref());
    d[40..56].copy_from_slice(&tool_id);
    d[56..88].copy_from_slice(payee.as_ref());
    d[88..120].copy_from_slice(mint.key.as_ref());
    d[120..128].copy_from_slice(&price.to_le_bytes());
    d[128] = 1;
    d[129..137].copy_from_slice(&now.to_le_bytes());
    d[137] = bump;
    msg!("PW_TOOL registered price={}", price);
    Ok(())
}

/// The seller's own Tool account, proven by owner, size, tag, re-derived address and stored seller.
fn load_owned(program_id: &Pubkey, seller: &AccountInfo, tool: &AccountInfo) -> ProgramResult {
    if !seller.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if tool.owner != program_id || tool.data_len() != TOOL_LEN {
        return Err(refuse(RegistryError::InvalidAccount));
    }
    let d = tool.try_borrow_data()?;
    if d[0..8] != TOOL_TAG {
        return Err(refuse(RegistryError::InvalidAccount));
    }
    let derived = Pubkey::create_program_address(&[b"tool", &d[8..40], &d[40..56], &d[137..138]], program_id)
        .map_err(|_| refuse(RegistryError::InvalidAccount))?;
    if derived != *tool.key {
        return Err(refuse(RegistryError::InvalidAccount));
    }
    if d[8..40] != seller.key.to_bytes() {
        return Err(refuse(RegistryError::Unauthorized));
    }
    Ok(())
}

fn update_price(program_id: &Pubkey, accounts: &[AccountInfo], args: &[u8]) -> ProgramResult {
    let [seller, tool] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    distinct(accounts)?;
    let price = u64::from_le_bytes(args.try_into().map_err(|_| refuse(RegistryError::InvalidInstruction))?);
    load_owned(program_id, seller, tool)?;
    if price == 0 {
        return Err(refuse(RegistryError::InvalidPrice));
    }
    let now = Clock::get()?.unix_timestamp;
    let mut d = tool.try_borrow_mut_data()?;
    d[120..128].copy_from_slice(&price.to_le_bytes());
    d[129..137].copy_from_slice(&now.to_le_bytes());
    Ok(())
}

fn set_active(program_id: &Pubkey, accounts: &[AccountInfo], args: &[u8]) -> ProgramResult {
    let [seller, tool] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    distinct(accounts)?;
    let active = match args {
        [0] => 0u8,
        [1] => 1u8,
        _ => return Err(refuse(RegistryError::InvalidInstruction)),
    };
    load_owned(program_id, seller, tool)?;
    let now = Clock::get()?.unix_timestamp;
    let mut d = tool.try_borrow_mut_data()?;
    d[128] = active;
    d[129..137].copy_from_slice(&now.to_le_bytes());
    Ok(())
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
