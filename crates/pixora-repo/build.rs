// sqlx::migrate! embeds scripts at compile time, including newly added files.
fn main() {
    println!("cargo:rerun-if-changed=../../migrations");
}
