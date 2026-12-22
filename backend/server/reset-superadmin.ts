
import { pool, hashPassword } from './database';

async function resetSuperAdmin() {
  const email = 'enyewmekete65@gmail.com';

  // Replace with your own new secure password
  const newPassword = 'Admin@1234';

  try {
    const passwordHash = await hashPassword(newPassword);

    const result = await pool.query(
      `UPDATE admin_users
       SET password_hash = $1,
           failed_login_attempts = 0,
           is_active = true,
           must_change_password = true
       WHERE LOWER(email) = LOWER($2)
         AND role = 'SUPER_ADMIN'
         AND deleted_at IS NULL
       RETURNING id, name, email, role`,
      [passwordHash, email]
    );

    if (result.rowCount === 0) {
      console.log('No matching Super Admin account found.');
    } else {
      console.log('Super Admin password reset successfully!');
      console.log(result.rows);
    }
  } catch (error) {
    console.error('Password reset failed:', error);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

resetSuperAdmin();
