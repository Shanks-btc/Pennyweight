//! Both programs, as built .so files, inside an in-process SVM with the real SPL Token and ATA programs.
//! Build first (see ../test.sh), then `cargo test`.

use litesvm::LiteSVM;
use solana_account::Account;
use solana_address::Address;
use solana_clock::Clock;
use solana_instruction::{AccountMeta, Instruction};
use solana_instruction_error::InstructionError;
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;
use solana_transaction_error::TransactionError;

const REGISTRY: Address = Address::from_str_const("5fhJy9rreM36XM7jeob5AWkXNF3NbjNmPgYa2egNUvQ7");
const VAULT: Address = Address::from_str_const("9HEp9CJQXLKxKa78QsJMSLz59bAWxKYAe8sdvK4XBS5Z");
const TOKEN: Address = Address::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA: Address = Address::from_str_const("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const SYSTEM: Address = Address::from_str_const("11111111111111111111111111111111");
const NOW: i64 = 1_800_000_000;
const LATER: i64 = NOW + 3600;

// Error codes. Registry 6100+, vault 6000+.
const REG_INVALID_INSTRUCTION: u32 = 6100;
const REG_INVALID_ACCOUNT: u32 = 6101;
const REG_UNAUTHORIZED: u32 = 6102;
const REG_INVALID_PRICE: u32 = 6103;
const REG_ALREADY_REGISTERED: u32 = 6104;
const INVALID_INSTRUCTION: u32 = 6000;
const INVALID_ACCOUNT: u32 = 6001;
const UNAUTHORIZED: u32 = 6002;
const INVALID_CAPS: u32 = 6003;
const INVALID_EXPIRY: u32 = 6004;
const INVALID_SELLER_LIST: u32 = 6005;
const INVALID_AGENT: u32 = 6006;
const KILLED: u32 = 6007;
const BUDGET_EXPIRED: u32 = 6008;
const UNKNOWN_TOOL: u32 = 6009;
const MINT_MISMATCH: u32 = 6010;
const PAYEE_NOT_ALLOWED: u32 = 6011;
const INVALID_AMOUNT: u32 = 6012;
const OVER_PER_CALL_CAP: u32 = 6013;
const OVER_TOTAL_CAP: u32 = 6014;
const INSUFFICIENT_VAULT: u32 = 6015;

#[derive(Debug, PartialEq)]
enum Failure {
    Code(u32),
    Missing, // MissingRequiredSignature
    Other(String),
}
type Outcome = Result<(), Failure>;
fn code(c: u32) -> Outcome {
    Err(Failure::Code(c))
}

// ---- addresses and instructions ----

fn pda(program: &Address, seeds: &[&[u8]]) -> Address {
    Address::find_program_address(seeds, program).0
}
fn tool_address(seller: &Address, id: &[u8; 16]) -> Address {
    pda(&REGISTRY, &[b"tool", seller.as_ref(), id])
}
fn budget_address(owner: &Address, id: u64) -> Address {
    pda(&VAULT, &[b"budget", owner.as_ref(), &id.to_le_bytes()])
}
fn ata(owner: &Address, mint: &Address) -> Address {
    pda(&ATA, &[owner.as_ref(), TOKEN.as_ref(), mint.as_ref()])
}
fn w(a: Address) -> AccountMeta {
    AccountMeta::new(a, false)
}
fn r(a: Address) -> AccountMeta {
    AccountMeta::new_readonly(a, false)
}
fn s(a: Address) -> AccountMeta {
    AccountMeta::new_readonly(a, true)
}
fn sw(a: Address) -> AccountMeta {
    AccountMeta::new(a, true)
}

fn register_ix(seller: Address, id: [u8; 16], payee: Address, mint: Address, price: u64) -> Instruction {
    let mut data = vec![0];
    data.extend_from_slice(&id);
    data.extend_from_slice(payee.as_ref());
    data.extend_from_slice(&price.to_le_bytes());
    Instruction { program_id: REGISTRY, accounts: vec![sw(seller), w(tool_address(&seller, &id)), r(mint), r(SYSTEM)], data }
}
fn update_price_ix(seller: Address, tool: Address, price: u64) -> Instruction {
    let mut data = vec![1];
    data.extend_from_slice(&price.to_le_bytes());
    Instruction { program_id: REGISTRY, accounts: vec![s(seller), w(tool)], data }
}
fn set_active_ix(seller: Address, tool: Address, active: u8) -> Instruction {
    Instruction { program_id: REGISTRY, accounts: vec![s(seller), w(tool)], data: vec![2, active] }
}

struct Terms {
    id: u64,
    agent: Address,
    total: u64,
    per_call: u64,
    expires: i64,
    sellers: Vec<Address>,
}
fn create_ix(owner: Address, mint: Address, t: &Terms) -> Instruction {
    let budget = budget_address(&owner, t.id);
    let mut data = vec![0];
    data.extend_from_slice(&t.id.to_le_bytes());
    data.extend_from_slice(t.agent.as_ref());
    data.extend_from_slice(&t.total.to_le_bytes());
    data.extend_from_slice(&t.per_call.to_le_bytes());
    data.extend_from_slice(&t.expires.to_le_bytes());
    data.push(t.sellers.len() as u8);
    for seller in &t.sellers {
        data.extend_from_slice(seller.as_ref());
    }
    let accounts = vec![sw(owner), w(budget), r(mint), w(ata(&budget, &mint)), r(TOKEN), r(ATA), r(SYSTEM)];
    Instruction { program_id: VAULT, accounts, data }
}
fn amount_data(tag: u8, amount: u64) -> Vec<u8> {
    let mut data = vec![tag];
    data.extend_from_slice(&amount.to_le_bytes());
    data
}
fn deposit_ix(owner: Address, budget: Address, mint: Address, amount: u64) -> Instruction {
    let accounts = vec![s(owner), r(budget), r(mint), w(ata(&owner, &mint)), w(ata(&budget, &mint)), r(TOKEN)];
    Instruction { program_id: VAULT, accounts, data: amount_data(1, amount) }
}
fn pay_ix(agent: Address, budget: Address, mint: Address, tool: Address, payee_token: Address, amount: u64) -> Instruction {
    let accounts = vec![s(agent), w(budget), r(mint), w(ata(&budget, &mint)), r(tool), w(payee_token), r(TOKEN)];
    Instruction { program_id: VAULT, accounts, data: amount_data(2, amount) }
}
fn kill_ix(signer: Address, budget: Address) -> Instruction {
    Instruction { program_id: VAULT, accounts: vec![s(signer), w(budget)], data: vec![3] }
}
fn resume_ix(owner: Address, budget: Address) -> Instruction {
    Instruction { program_id: VAULT, accounts: vec![s(owner), w(budget)], data: vec![4] }
}
fn withdraw_ix(owner: Address, budget: Address, mint: Address) -> Instruction {
    let accounts = vec![sw(owner), w(budget), r(mint), w(ata(&budget, &mint)), w(ata(&owner, &mint)), r(TOKEN)];
    Instruction { program_id: VAULT, accounts, data: vec![5] }
}

// ---- the world ----

struct World {
    svm: LiteSVM,
    payer: Keypair,
    owner: Keypair,
    agent: Keypair,
    seller: Keypair,
    mint: Address,
    tool: Address,
    budget: Address,
    payee_token: Address,
}

const TOOL_ID: [u8; 16] = [7; 16];

impl World {
    /// The two programs loaded, keys funded, a mint and the token accounts. No tool or budget yet.
    fn empty() -> World {
        let dir = std::env::var("PW_SBF_DIR").unwrap_or_else(|_| concat!(env!("CARGO_MANIFEST_DIR"), "/../target/deploy").into());
        let mut svm = LiteSVM::new();
        svm.add_program_from_file(REGISTRY, format!("{dir}/pennyweight_registry.so")).expect("build the programs first");
        svm.add_program_from_file(VAULT, format!("{dir}/pennyweight_vault.so")).expect("build the programs first");
        let mut clock: Clock = svm.get_sysvar();
        clock.unix_timestamp = NOW;
        svm.set_sysvar(&clock);

        let (payer, owner, agent, seller) = (Keypair::new(), Keypair::new(), Keypair::new(), Keypair::new());
        for key in [&payer, &owner, &agent, &seller] {
            svm.airdrop(&key.pubkey(), 10_000_000_000).unwrap();
        }
        let mint = Keypair::new().pubkey();
        let budget = budget_address(&owner.pubkey(), 1);
        let tool = tool_address(&seller.pubkey(), &TOOL_ID);
        let mut world = World { svm, payer, owner, agent, seller, mint, tool, budget, payee_token: Address::default() };
        world.add_mint(mint);
        let owner_key = world.owner.pubkey();
        let seller_key = world.seller.pubkey();
        world.add_token(ata(&owner_key, &mint), mint, owner_key, 10_000);
        world.payee_token = ata(&seller_key, &mint);
        let payee_token = world.payee_token;
        world.add_token(payee_token, mint, seller_key, 0);
        world
    }

    /// Plus a registered tool at 1000, a budget (total 3000, per call 2000, that seller) and 5000 deposited.
    fn new() -> World {
        let mut world = World::empty();
        world.register(TOOL_ID, 1000).unwrap();
        world.create(&world.terms()).unwrap();
        world.deposit(5000).unwrap();
        world
    }

    fn terms(&self) -> Terms {
        Terms { id: 1, agent: self.agent.pubkey(), total: 3000, per_call: 2000, expires: LATER, sellers: vec![self.seller.pubkey()] }
    }

    fn put(&mut self, address: Address, owner: Address, data: Vec<u8>) {
        let lamports = self.svm.minimum_balance_for_rent_exemption(data.len());
        self.svm.set_account(address, Account { lamports, data, owner, executable: false, rent_epoch: 0 }).unwrap();
    }
    fn add_mint(&mut self, mint: Address) {
        let mut data = vec![0u8; 82];
        data[44] = 6;
        data[45] = 1;
        self.put(mint, TOKEN, data);
    }
    fn add_token(&mut self, at: Address, mint: Address, owner: Address, amount: u64) {
        let mut data = vec![0u8; 165];
        data[0..32].copy_from_slice(mint.as_ref());
        data[32..64].copy_from_slice(owner.as_ref());
        data[64..72].copy_from_slice(&amount.to_le_bytes());
        data[108] = 1;
        self.put(at, TOKEN, data);
    }
    fn data(&self, address: Address) -> Vec<u8> {
        self.svm.get_account(&address).expect("account").data
    }
    fn number(&self, address: Address, at: usize) -> u64 {
        u64::from_le_bytes(self.data(address)[at..at + 8].try_into().unwrap())
    }
    fn tokens(&self, account: Address) -> u64 {
        self.number(account, 64)
    }
    fn gone(&self, address: Address) -> bool {
        self.svm.get_account(&address).map_or(true, |a| a.lamports == 0)
    }
    fn lamports(&self, address: Address) -> u64 {
        self.svm.get_account(&address).map_or(0, |a| a.lamports)
    }

    fn send(&mut self, ix: Instruction, signers: &[&Keypair]) -> Outcome {
        self.svm.expire_blockhash();
        let mut all = vec![&self.payer];
        all.extend_from_slice(signers);
        let message = Message::new(&[ix], Some(&self.payer.pubkey()));
        let tx = Transaction::new(&all, message, self.svm.latest_blockhash());
        match self.svm.send_transaction(tx) {
            Ok(_) => Ok(()),
            Err(failed) => Err(match failed.err {
                TransactionError::InstructionError(_, InstructionError::Custom(c)) => Failure::Code(c),
                TransactionError::InstructionError(_, InstructionError::MissingRequiredSignature) => Failure::Missing,
                other => Failure::Other(format!("{other:?}")),
            }),
        }
    }

    fn register(&mut self, id: [u8; 16], price: u64) -> Outcome {
        let seller = self.seller.insecure_clone();
        self.send(register_ix(seller.pubkey(), id, seller.pubkey(), self.mint, price), &[&seller])
    }
    fn create(&mut self, terms: &Terms) -> Outcome {
        let owner = self.owner.insecure_clone();
        self.send(create_ix(owner.pubkey(), self.mint, terms), &[&owner])
    }
    fn deposit(&mut self, amount: u64) -> Outcome {
        let owner = self.owner.insecure_clone();
        self.send(deposit_ix(owner.pubkey(), self.budget, self.mint, amount), &[&owner])
    }
    fn pay_with(&mut self, tool: Address, payee_token: Address, amount: u64) -> Outcome {
        let agent = self.agent.insecure_clone();
        self.send(pay_ix(agent.pubkey(), self.budget, self.mint, tool, payee_token, amount), &[&agent])
    }
    fn pay(&mut self, amount: u64) -> Outcome {
        self.pay_with(self.tool, self.payee_token, amount)
    }
    fn set_time(&mut self, unix_timestamp: i64) {
        let mut clock: Clock = self.svm.get_sysvar();
        clock.unix_timestamp = unix_timestamp;
        self.svm.set_sysvar(&clock);
    }
    fn spent(&self) -> u64 {
        self.number(self.budget, 128)
    }
}

// ---- registry ----

#[test]
fn registry_register_update_price_and_set_active() {
    let mut t = World::empty();
    t.register(TOOL_ID, 1000).unwrap();
    let d = t.data(t.tool);
    assert_eq!(d.len(), 138);
    assert_eq!(&d[0..8], b"PWTOOL01");
    assert_eq!(&d[8..40], t.seller.pubkey().as_ref());
    assert_eq!(&d[56..88], t.seller.pubkey().as_ref());
    assert_eq!(&d[88..120], t.mint.as_ref());
    assert_eq!((t.number(t.tool, 120), d[128]), (1000, 1));

    let seller = t.seller.insecure_clone();
    t.send(update_price_ix(seller.pubkey(), t.tool, 1500), &[&seller]).unwrap();
    assert_eq!(t.number(t.tool, 120), 1500);
    t.send(set_active_ix(seller.pubkey(), t.tool, 0), &[&seller]).unwrap();
    assert_eq!(t.data(t.tool)[128], 0);
    t.send(set_active_ix(seller.pubkey(), t.tool, 1), &[&seller]).unwrap();
    assert_eq!(t.data(t.tool)[128], 1);
}

#[test]
fn registry_refuses_a_zero_price_and_a_second_registration() {
    let mut t = World::empty();
    assert_eq!(t.register(TOOL_ID, 0), code(REG_INVALID_PRICE));
    t.register(TOOL_ID, 1000).unwrap();
    assert_eq!(t.register(TOOL_ID, 9), code(REG_ALREADY_REGISTERED));
    let seller = t.seller.insecure_clone();
    assert_eq!(t.send(update_price_ix(seller.pubkey(), t.tool, 0), &[&seller]), code(REG_INVALID_PRICE));
}

#[test]
fn registry_lets_only_the_seller_change_a_tool() {
    let mut t = World::new();
    let owner = t.owner.insecure_clone();
    assert_eq!(t.send(update_price_ix(owner.pubkey(), t.tool, 1), &[&owner]), code(REG_UNAUTHORIZED));
    assert_eq!(t.send(set_active_ix(owner.pubkey(), t.tool, 0), &[&owner]), code(REG_UNAUTHORIZED));
    // Not a Tool account at all.
    assert_eq!(t.send(update_price_ix(owner.pubkey(), t.budget, 1), &[&owner]), code(REG_INVALID_ACCOUNT));
}

#[test]
fn registry_checks_mint_address_signer_and_instruction() {
    let mut t = World::empty();
    let seller = t.seller.insecure_clone();
    let good = register_ix(seller.pubkey(), TOOL_ID, seller.pubkey(), t.mint, 5);

    let mut bad_mint = good.clone();
    bad_mint.accounts[2] = r(t.payee_token);
    assert_eq!(t.send(bad_mint, &[&seller]), code(REG_INVALID_ACCOUNT));
    let mut wrong_address = good.clone();
    wrong_address.accounts[1] = w(tool_address(&seller.pubkey(), &[8; 16]));
    assert_eq!(t.send(wrong_address, &[&seller]), code(REG_INVALID_ACCOUNT));
    let mut unsigned = good.clone();
    unsigned.accounts[0] = w(seller.pubkey());
    assert_eq!(t.send(unsigned, &[]), Err(Failure::Missing));

    let mut unknown = good.clone();
    unknown.data = vec![9];
    assert_eq!(t.send(unknown, &[&seller]), code(REG_INVALID_INSTRUCTION));
    let mut short = good;
    short.data.truncate(20);
    assert_eq!(t.send(short, &[&seller]), code(REG_INVALID_INSTRUCTION));
}

#[test]
fn registry_registers_even_if_the_address_was_sent_lamports_first() {
    let mut t = World::empty();
    let tool = t.tool;
    t.svm.airdrop(&tool, 5_000_000).unwrap();
    t.register(TOOL_ID, 1000).unwrap();
    assert_eq!(t.data(tool).len(), 138);
}

// ---- create and deposit ----

#[test]
fn create_budget_stores_the_terms_and_opens_the_vault() {
    let t = World::new();
    let d = t.data(t.budget);
    assert_eq!(d.len(), 411);
    assert_eq!(&d[0..8], b"PWBUDGT1");
    assert_eq!(&d[8..40], t.owner.pubkey().as_ref());
    assert_eq!(&d[48..80], t.agent.pubkey().as_ref());
    assert_eq!(&d[80..112], t.mint.as_ref());
    assert_eq!((t.number(t.budget, 112), t.number(t.budget, 120), t.spent()), (3000, 2000, 0));
    assert_eq!((d[152], d[153]), (0, 1));
    assert_eq!(&d[154..186], t.seller.pubkey().as_ref());
    let vault = ata(&t.budget, &t.mint);
    assert_eq!(&t.data(vault)[32..64], t.budget.as_ref());
    assert_eq!(t.tokens(vault), 5000);
}

#[test]
fn create_budget_refuses_bad_caps_expiry_sellers_and_agent() {
    let mut t = World::empty();
    let mut x = t.terms();
    x.per_call = 3001;
    assert_eq!(t.create(&x), code(INVALID_CAPS));
    x = t.terms();
    x.total = 0;
    x.per_call = 0;
    assert_eq!(t.create(&x), code(INVALID_CAPS));
    x = t.terms();
    x.expires = NOW;
    assert_eq!(t.create(&x), code(INVALID_EXPIRY));
    x = t.terms();
    x.sellers = vec![];
    assert_eq!(t.create(&x), code(INVALID_SELLER_LIST));
    x.sellers = (0..9).map(|_| Keypair::new().pubkey()).collect();
    assert_eq!(t.create(&x), code(INVALID_SELLER_LIST));
    x.sellers = vec![t.seller.pubkey(), t.seller.pubkey()];
    assert_eq!(t.create(&x), code(INVALID_SELLER_LIST));
    x = t.terms();
    x.agent = t.owner.pubkey();
    assert_eq!(t.create(&x), code(INVALID_AGENT));
    // Eight sellers is the most that fits.
    x = t.terms();
    x.sellers = (0..8).map(|_| Keypair::new().pubkey()).collect();
    t.create(&x).unwrap();
}

#[test]
fn a_budget_cannot_be_created_twice_or_forged() {
    let mut t = World::new();
    let mut generous = t.terms();
    generous.total = 1_000_000;
    generous.per_call = 1_000_000;
    assert!(matches!(t.create(&generous), Err(Failure::Other(_))));
    assert_eq!(t.number(t.budget, 112), 3000);

    // The agent cannot rewrite it either: its own signature derives another address.
    let agent = t.agent.insecure_clone();
    let mut ix = create_ix(agent.pubkey(), t.mint, &{
        let mut x = t.terms();
        x.agent = Keypair::new().pubkey();
        x
    });
    ix.accounts[1] = w(t.budget);
    ix.accounts[3] = w(ata(&t.budget, &t.mint));
    assert_eq!(t.send(ix, &[&agent]), code(INVALID_ACCOUNT));

    // A copy of the data in an account another program owns, or at another address, is not a budget.
    let copy = t.data(t.budget);
    let elsewhere = Keypair::new().pubkey();
    for owner in [REGISTRY, VAULT] {
        t.put(elsewhere, owner, copy.clone());
        assert_eq!(t.send(kill_ix(agent.pubkey(), elsewhere), &[&agent]), code(INVALID_ACCOUNT));
    }
}

#[test]
fn a_budget_can_be_created_at_an_address_that_was_sent_lamports_first() {
    let mut t = World::empty();
    let budget = t.budget;
    t.svm.airdrop(&budget, 2_000_000).unwrap();
    t.create(&t.terms()).unwrap();
    assert_eq!(t.data(budget).len(), 411);
}

#[test]
fn deposit_is_for_the_owner_and_the_budgets_mint() {
    let mut t = World::new();
    assert_eq!(t.tokens(ata(&t.owner.pubkey(), &t.mint)), 5000);
    assert_eq!(t.deposit(0), code(INVALID_AMOUNT));

    let agent = t.agent.insecure_clone();
    assert_eq!(t.send(deposit_ix(agent.pubkey(), t.budget, t.mint, 1), &[&agent]), code(UNAUTHORIZED));

    let owner = t.owner.insecure_clone();
    let other = Keypair::new().pubkey();
    t.add_mint(other);
    let mut wrong_mint = deposit_ix(owner.pubkey(), t.budget, t.mint, 1);
    wrong_mint.accounts[2] = r(other);
    assert_eq!(t.send(wrong_mint, &[&owner]), code(MINT_MISMATCH));

    let other_tokens = ata(&owner.pubkey(), &other);
    t.add_token(other_tokens, other, owner.pubkey(), 100);
    let mut wrong_source = deposit_ix(owner.pubkey(), t.budget, t.mint, 1);
    wrong_source.accounts[3] = w(other_tokens);
    assert_eq!(t.send(wrong_source, &[&owner]), code(MINT_MISMATCH));

    let mut not_the_vault = deposit_ix(owner.pubkey(), t.budget, t.mint, 1);
    not_the_vault.accounts[4] = w(t.payee_token);
    assert_eq!(t.send(not_the_vault, &[&owner]), code(INVALID_ACCOUNT));
}

// ---- pay ----

#[test]
fn pay_moves_exactly_the_price_and_counts_the_call() {
    let mut t = World::new();
    t.pay(1000).unwrap();
    assert_eq!(t.tokens(t.payee_token), 1000);
    assert_eq!(t.tokens(ata(&t.budget, &t.mint)), 4000);
    assert_eq!((t.spent(), t.number(t.budget, 136)), (1000, 1));
}

#[test]
fn paying_exactly_the_total_cap_works_and_one_more_unit_is_refused() {
    let mut t = World::new();
    for _ in 0..3 {
        t.pay(1000).unwrap();
    }
    assert_eq!(t.spent(), 3000);
    assert_eq!(t.pay(1000), code(OVER_TOTAL_CAP));
    t.register([1; 16], 1).unwrap();
    let one_unit = tool_address(&t.seller.pubkey(), &[1; 16]);
    assert_eq!(t.pay_with(one_unit, t.payee_token, 1), code(OVER_TOTAL_CAP));
    assert_eq!((t.spent(), t.tokens(t.payee_token)), (3000, 3000));
}

#[test]
fn pay_refuses_a_wrong_amount_and_a_price_over_the_per_call_cap() {
    let mut t = World::new();
    assert_eq!(t.pay(999), code(INVALID_AMOUNT));
    assert_eq!(t.pay(1001), code(INVALID_AMOUNT));
    t.register([2; 16], 2001).unwrap();
    let dear = tool_address(&t.seller.pubkey(), &[2; 16]);
    assert_eq!(t.pay_with(dear, t.payee_token, 2001), code(OVER_PER_CALL_CAP));
    assert_eq!(t.spent(), 0);
}

#[test]
fn pay_refuses_a_wrong_payee_token_account() {
    let mut t = World::new();
    let owner_tokens = ata(&t.owner.pubkey(), &t.mint);
    assert_eq!(t.pay_with(t.tool, owner_tokens, 1000), code(PAYEE_NOT_ALLOWED));
    let other = Keypair::new().pubkey();
    t.add_mint(other);
    let seller_other = ata(&t.seller.pubkey(), &other);
    t.add_token(seller_other, other, t.seller.pubkey(), 0);
    assert_eq!(t.pay_with(t.tool, seller_other, 1000), code(PAYEE_NOT_ALLOWED));
    assert_eq!(t.pay_with(t.tool, t.mint, 1000), code(INVALID_ACCOUNT)); // the mint passed twice
}

#[test]
fn pay_refuses_fake_inactive_and_unlisted_tools() {
    let mut t = World::new();
    let real = t.data(t.tool);
    let fake = Keypair::new().pubkey();
    // Same bytes, but written by someone else.
    t.put(fake, VAULT, real.clone());
    assert_eq!(t.pay_with(fake, t.payee_token, 1000), code(UNKNOWN_TOOL));
    // Owned by the registry, but not at the address its own fields derive.
    t.put(fake, REGISTRY, real.clone());
    assert_eq!(t.pay_with(fake, t.payee_token, 1000), code(UNKNOWN_TOOL));
    // Right owner and size, wrong tag.
    let mut untagged = real.clone();
    untagged[0] = b'X';
    t.put(fake, REGISTRY, untagged);
    assert_eq!(t.pay_with(fake, t.payee_token, 1000), code(UNKNOWN_TOOL));

    let seller = t.seller.insecure_clone();
    t.send(set_active_ix(seller.pubkey(), t.tool, 0), &[&seller]).unwrap();
    assert_eq!(t.pay(1000), code(UNKNOWN_TOOL));

    // A real tool of a seller the owner did not list.
    let stranger = Keypair::new();
    t.svm.airdrop(&stranger.pubkey(), 1_000_000_000).unwrap();
    t.send(register_ix(stranger.pubkey(), TOOL_ID, stranger.pubkey(), t.mint, 1000), &[&stranger]).unwrap();
    let theirs = ata(&stranger.pubkey(), &t.mint);
    t.add_token(theirs, t.mint, stranger.pubkey(), 0);
    assert_eq!(t.pay_with(tool_address(&stranger.pubkey(), &TOOL_ID), theirs, 1000), code(UNKNOWN_TOOL));
    assert_eq!(t.spent(), 0);
}

#[test]
fn pay_refuses_a_tool_priced_in_another_mint() {
    let mut t = World::new();
    let other = Keypair::new().pubkey();
    t.add_mint(other);
    let seller = t.seller.insecure_clone();
    t.send(register_ix(seller.pubkey(), [3; 16], seller.pubkey(), other, 1000), &[&seller]).unwrap();
    assert_eq!(t.pay_with(tool_address(&seller.pubkey(), &[3; 16]), t.payee_token, 1000), code(MINT_MISMATCH));
}

#[test]
fn pay_refuses_when_the_vault_holds_too_little() {
    let mut t = World::empty();
    t.register(TOOL_ID, 1000).unwrap();
    t.create(&t.terms()).unwrap();
    t.deposit(999).unwrap();
    assert_eq!(t.pay(1000), code(INSUFFICIENT_VAULT));
}

#[test]
fn pay_refuses_once_the_budget_has_expired() {
    let mut t = World::new();
    t.set_time(LATER - 1);
    t.pay(1000).unwrap();
    t.set_time(LATER);
    assert_eq!(t.pay(1000), code(BUDGET_EXPIRED));
    t.set_time(LATER + 10_000);
    assert_eq!(t.pay(1000), code(BUDGET_EXPIRED));
}

#[test]
fn only_the_agent_can_pay() {
    let mut t = World::new();
    let owner = t.owner.insecure_clone();
    let ix = pay_ix(owner.pubkey(), t.budget, t.mint, t.tool, t.payee_token, 1000);
    assert_eq!(t.send(ix, &[&owner]), code(UNAUTHORIZED));
    assert_eq!(t.spent(), 0);
}

#[test]
fn kill_then_resume() {
    let mut t = World::new();
    let (owner, agent, seller) = (t.owner.insecure_clone(), t.agent.insecure_clone(), t.seller.insecure_clone());
    assert_eq!(t.send(kill_ix(seller.pubkey(), t.budget), &[&seller]), code(UNAUTHORIZED));
    t.send(kill_ix(agent.pubkey(), t.budget), &[&agent]).unwrap();
    assert_eq!(t.pay(1000), code(KILLED));
    assert_eq!(t.send(resume_ix(agent.pubkey(), t.budget), &[&agent]), code(UNAUTHORIZED));
    t.send(resume_ix(owner.pubkey(), t.budget), &[&owner]).unwrap();
    t.pay(1000).unwrap();
    t.send(kill_ix(owner.pubkey(), t.budget), &[&owner]).unwrap();
    assert_eq!(t.pay(1000), code(KILLED));
}

#[test]
fn the_agent_cannot_withdraw() {
    let mut t = World::new();
    let agent = t.agent.insecure_clone();
    t.add_token(ata(&agent.pubkey(), &t.mint), t.mint, agent.pubkey(), 0);
    assert_eq!(t.send(withdraw_ix(agent.pubkey(), t.budget, t.mint), &[&agent]), code(UNAUTHORIZED));
    assert_eq!(t.tokens(ata(&t.budget, &t.mint)), 5000);
}

// ---- withdraw ----

#[test]
fn withdraw_and_close_returns_the_balance_and_closes_both_accounts() {
    let mut t = World::new();
    t.pay(1000).unwrap();
    let owner = t.owner.insecure_clone();
    let vault = ata(&t.budget, &t.mint);
    let owner_tokens = ata(&owner.pubkey(), &t.mint);
    let rent = t.lamports(t.budget) + t.lamports(vault);
    let before = t.lamports(owner.pubkey());

    t.send(withdraw_ix(owner.pubkey(), t.budget, t.mint), &[&owner]).unwrap();
    assert_eq!(t.tokens(owner_tokens), 5000 + 4000);
    assert!(t.gone(vault) && t.gone(t.budget));
    assert_eq!(t.lamports(owner.pubkey()), before + rent);
    // Nothing is left to pay from.
    assert!(t.pay(1000).is_err());
}

#[test]
fn the_owner_can_withdraw_when_the_budget_is_stopped_or_expired() {
    let mut t = World::new();
    let owner = t.owner.insecure_clone();
    t.send(kill_ix(owner.pubkey(), t.budget), &[&owner]).unwrap();
    t.set_time(LATER + 1);
    t.send(withdraw_ix(owner.pubkey(), t.budget, t.mint), &[&owner]).unwrap();
    assert!(t.gone(t.budget));
}

#[test]
fn withdraw_checks_the_mint_and_the_destination() {
    let mut t = World::new();
    let owner = t.owner.insecure_clone();
    let mut to_someone_else = withdraw_ix(owner.pubkey(), t.budget, t.mint);
    to_someone_else.accounts[4] = w(t.payee_token);
    assert_eq!(t.send(to_someone_else, &[&owner]), code(INVALID_ACCOUNT));
    let other = Keypair::new().pubkey();
    t.add_mint(other);
    let mut wrong_mint = withdraw_ix(owner.pubkey(), t.budget, t.mint);
    wrong_mint.accounts[2] = r(other);
    assert_eq!(t.send(wrong_mint, &[&owner]), code(MINT_MISMATCH));
}

// ---- the security checklist ----

#[test]
fn every_instruction_needs_its_signer() {
    let mut t = World::new();
    let (owner, agent) = (t.owner.pubkey(), t.agent.pubkey());
    let fresh = Terms { id: 2, ..t.terms() };
    let calls = [
        create_ix(owner, t.mint, &fresh),
        deposit_ix(owner, t.budget, t.mint, 1),
        pay_ix(agent, t.budget, t.mint, t.tool, t.payee_token, 1000),
        kill_ix(owner, t.budget),
        resume_ix(owner, t.budget),
        withdraw_ix(owner, t.budget, t.mint),
    ];
    for mut ix in calls {
        ix.accounts[0].is_signer = false;
        assert_eq!(t.send(ix, &[]), Err(Failure::Missing));
    }
    let seller = t.seller.pubkey();
    for mut ix in [update_price_ix(seller, t.tool, 1), set_active_ix(seller, t.tool, 0)] {
        ix.accounts[0].is_signer = false;
        assert_eq!(t.send(ix, &[]), Err(Failure::Missing));
    }
}

#[test]
fn token_program_duplicate_accounts_and_instruction_data_are_checked() {
    let mut t = World::new();
    let (owner, agent) = (t.owner.insecure_clone(), t.agent.insecure_clone());
    let pay = pay_ix(agent.pubkey(), t.budget, t.mint, t.tool, t.payee_token, 1000);

    let mut fake_token_program = pay.clone();
    fake_token_program.accounts[6] = r(REGISTRY);
    assert_eq!(t.send(fake_token_program, &[&agent]), code(INVALID_ACCOUNT));
    let mut vault_as_payee = pay.clone();
    vault_as_payee.accounts[5] = w(ata(&t.budget, &t.mint));
    assert_eq!(t.send(vault_as_payee, &[&agent]), code(INVALID_ACCOUNT));
    let mut long = pay;
    long.data.push(0);
    assert_eq!(t.send(long, &[&agent]), code(INVALID_INSTRUCTION));

    let mut unknown = kill_ix(owner.pubkey(), t.budget);
    unknown.data = vec![6];
    assert_eq!(t.send(unknown, &[&owner]), code(INVALID_INSTRUCTION));
    let mut empty = kill_ix(owner.pubkey(), t.budget);
    empty.data = vec![];
    assert_eq!(t.send(empty, &[&owner]), code(INVALID_INSTRUCTION));
    assert_eq!(t.spent(), 0);
}
