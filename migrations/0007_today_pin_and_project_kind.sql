-- today_pin:今日任務的釘選狀態,跟截止日分開存,加入今日任務不再改動她設定的日期。
--   'in'  = 手動加入今日任務(不管截止日是哪天)
--   'out' = 手動移出(截止日到了也不自動出現)
--   NULL  = 依截止日自動判斷(截止日是今天或已過就出現)
ALTER TABLE tasks ADD COLUMN today_pin TEXT;

-- kind:專案屬於工作或私事,畫面上方切換時只顯示同一類。
ALTER TABLE projects ADD COLUMN kind TEXT NOT NULL DEFAULT 'work';
UPDATE projects SET kind = 'personal' WHERE name IN ('出貨', '投票站');
