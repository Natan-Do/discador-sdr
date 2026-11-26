-- Login único sem diferenciar maiúsculas (o login é sempre gravado aparado e em minúsculas).
create unique index usuarios_login_minusculo on usuarios (lower(login));
